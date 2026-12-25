---
id: console/pages/password-access
title: "Ravi Pages Password Access"
kind: feature
domain: console
capability: pages
feature: password-access
tags:
  - ravi-pages
  - password-access
  - cloudflare
  - security
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Pages Password Access

## Intent

Ravi Pages MAY let an authorized operator protect a site default or one stable
route with a shared password. A visitor who knows that password can open the
published page without a Ravi/WorkOS account.

Password access is for low-friction sharing. It MUST NOT replace organization
membership, project authorization, or `private` Pages for sensitive customer
data.

## Access Modes

The Pages-specific visibility type supports:

- `public`: anonymous access without a gate;
- `password`: anonymous access after the current shared-password gate;
- `protected_link`: Console-authenticated protected access;
- `private`: Console-authenticated Ravi project access.

The modes are mutually exclusive after site-default and route visibility are
resolved. If a route is explicitly non-public, it wins. A public route inherits
a non-public site default.

The generic artifact visibility enum MUST remain separate. An artifact MAY be
private while its selected version is published through any explicit Pages
access mode.

## Stable Policy Scope

Password verifier state MUST be separate from immutable content releases.

Console SHOULD store:

```text
page_password_policies
  id
  organization_id
  project_id
  site_id
  route_id nullable
  password_hash
  version
  status
  configured_by_user_id nullable
  rotated_at
  disabled_at nullable
  created_at
  updated_at
```

`route_id = null` denotes the site-default password policy. A non-null stable
`page_routes.id` denotes one route policy. There MUST be at most one policy per
site scope and one per route scope.

When effective visibility is `password`:

- an explicit route-password visibility requires an active route policy;
- a public route inheriting a site-password default requires the active site
  policy;
- a missing, disabled, or malformed policy fails closed;
- the Worker MUST NOT read R2 bytes before policy/session validation succeeds.

Content rollback MUST NOT reactivate an old password. Password rotation and
content release history are independent.

## Password Material

Console MUST accept passwords only over authenticated operator mutations or the
Worker internal control boundary over TLS.

Passwords MUST:

- contain between 8 and 128 Unicode characters after NFC normalization;
- be hashed with Argon2id using per-password random salt and production-safe
  parameters;
- never be stored or returned as plaintext;
- never be included in URL parameters, shell arguments, edge manifests,
  release manifests, route JSON, logs, traces, Sentry context, or audit events;
- never expose the current value through a read API.

Read projections MAY return only safe state such as `configured`, policy scope,
version, and update time. Hashes and salts are write-only server state.

The OSS CLI MUST expose the route-scoped contract as:

```text
ravi pages password set [project] <site> [--route <path>] [--stdin]
ravi pages password status [project] <site> [--route <path>]
ravi pages password remove [project] <site> --visibility <replacement> [--route <path>]
```

`project` MAY come from the saved Console scope. `route` defaults to `/`.
Password input MUST come from a hidden, confirmed TTY prompt or from stdin when
`--stdin` is explicit. The CLI MUST NOT accept `--password`, environment-based
password input, or a positional password. The password MUST NOT appear in
process arguments, shell history, logs, audit metadata, errors, JSON output, or
persisted OSS state.

The CLI bridge owns only cloud authentication, safe input, transport, typed
output, and human-readable rendering. Password policy, hashing, authorization,
release mutation, and audit remain Console-owned.

## Visitor Flow

The browser flow is:

```text
1. Browser requests a password-protected URL.
2. Worker resolves host, release, route, and effective visibility without
   returning object metadata to the browser.
3. Without a valid password session, Worker returns branded challenge HTML in
   Brazilian Portuguese with a short-lived, host-only form challenge token.
4. Browser posts password and same-host return target to a reserved Worker path.
5. Worker validates method, request provenance, return target, size, and token
   shape, then forwards host/path/password to Console over the authenticated
   control boundary. Request provenance is satisfied by the host-bound form
   challenge, an exact same-origin `Origin`, or trusted same-origin browser
   Fetch Metadata for a document navigation.
6. Console resolves the current route and policy, applies abuse controls, and
   verifies Argon2id.
7. On success Console creates an opaque, server-visible password session and
   returns only cookie material to the Worker.
8. Worker sets a host-only cookie and redirects to the clean original URL.
9. Subsequent resolve calls include the opaque password session.
10. Console rechecks host, site, route/policy scope, policy version, status, and
    expiration before returning object metadata.
```

Wrong passwords MUST return the same coarse browser error. The response MUST
not reveal whether the site, route, policy, or password exists.

All visitor-facing challenge copy and validation errors MUST be rendered in
Brazilian Portuguese. Machine-facing JSON error identifiers remain stable and
MUST NOT be translated.

The form challenge token MUST:

- be generated at the Worker with at least 120 bits of entropy;
- appear in one hidden form field and one `__Host-` cookie scoped to `/`;
- use `Secure`, `HttpOnly`, `SameSite=Lax`, no `Domain`, and a maximum lifetime
  of ten minutes;
- be compared before forwarding an origin-less submission to Console;
- never be sent to Console, included in a URL, logged, or persisted;
- rotate whenever challenge HTML is rendered and be cleared after success.

An exact same-origin `Origin` remains a valid compatibility path. If `Origin`
is unavailable, the Worker MAY accept a legacy already-open form only when
`Sec-Fetch-Site: same-origin`, `Sec-Fetch-Mode: navigate`, and
`Sec-Fetch-Dest: document` are all present. A mismatched origin or cross-site
Fetch Metadata without the host-bound challenge MUST fail before Console.

## Password Sessions

Console SHOULD store:

```text
page_password_sessions
  id
  session_token_hash
  organization_id
  project_id
  site_id
  route_id nullable
  policy_id
  policy_version
  status
  issued_for_host
  expires_at
  revoked_at nullable
  last_used_at nullable
  last_request_id nullable
  created_at
  updated_at
```

The raw token MUST NOT be stored. It MUST be a high-entropy opaque value and be
stored only as a keyed hash.

The Worker MUST set:

```text
__Host-ravi_page_password_session=<opaque>
Path=/
Secure
HttpOnly
SameSite=Lax
```

The cookie MUST NOT set `Domain`. Sessions MUST bind to host, site, policy,
policy version, and either one route or the site-default scope. Route-scoped
sessions MUST NOT authorize neighboring routes. Site-scoped sessions MAY
authorize routes that inherit that same site policy.

The default TTL SHOULD be 12 hours and MUST be bounded. Changing or removing a
password increments/disables the policy so all older sessions fail immediately.

## Control Plane Contracts

Authorized Console mutations MUST support:

- configure or rotate a site-default password;
- configure or rotate a route password;
- clear a password policy;
- switch visibility to `password` only when the matching policy is active;
- return safe policy state without verifier material.

The operator overlay MAY combine password configuration and the visibility
switch in one mutation. The mutation MUST first create/rotate the policy and
only then activate a release whose route visibility is `password`. Failure to
activate the release leaves no public exposure.

The authenticated CLI control-plane contract is:

```text
POST /api/cli/projects/{projectRef}/pages/password
```

It accepts a bounded JSON body with `action`, `siteRef`, `path`, and only the
fields required by that action:

- `set`: includes `password`; Console configures/rotates the route policy and
  activates route visibility `password` in the same operator operation;
- `status`: returns safe route, release, effective visibility, and policy state;
- `remove`: includes replacement `visibility` from
  `public|protected_link|private`; Console activates that visibility before it
  disables the route policy.

`set` and `remove` require project write access. `status` requires project read
access. The endpoint MUST resolve the site inside the authenticated
organization and project, target the stable route identity behind the active
release, use bounded request bodies, and return `Cache-Control: no-store`.

Non-password route visibility (`public|private|protected_link`) without a
password policy mutation uses
`PATCH /api/cli/projects/{projectRef}/pages/visibility`. That endpoint MUST
NOT accept `password`.

The operation ordering is fail-safe:

- if policy creation succeeds and release activation fails, the unused policy
  MAY remain active but the route is not exposed as password-accessible;
- if replacement visibility succeeds and policy disable fails, the policy MAY
  remain unused but no longer gates the route;
- retries MUST be safe and MUST never require reading the current password.

The Worker owns same-host browser paths. It MUST proxy password verification to
Console and MUST NOT verify hashes or persist password policy itself.

## Cache And Browser Response

Challenge responses and password-protected content MUST use `Cache-Control:
private, no-store` or stricter shared-cache prevention. Responses MUST vary on
the password-session cookie when relevant.

Challenge HTML MUST be branded, accessible, mobile-safe, `noindex`, and must not
load the protected page object before successful verification. It MUST preserve
the original path and query through a same-host validated return target.

## Abuse Control

Worker and Console MUST bound password submissions by body size and rate-limit
attempts by safe combinations of client address, host, route/policy, and time
window. Internal control authentication failure and repeated password failure
MUST be observable without recording the password or its verifier.

Production MAY add Cloudflare-native distributed rate limiting. The Console
contract MUST remain provider-neutral and fail closed when abuse-control or
policy validation cannot complete.

## Audit

Console MUST audit:

- password policy configured;
- password policy rotated;
- password policy disabled;
- password verification allowed;
- password verification denied with coarse reason;
- password session created, expired, revoked, or rejected for scope/version.

Safe metadata MAY include organization/project/site/route/policy ids, policy
version, host, normalized path, request id, actor id for configuration, and
coarse reason. Passwords, hashes, salts, raw cookies, and client addresses MUST
NOT be present.

## Acceptance Criteria

- An authorized operator can configure, rotate, and remove site or route
  password protection without republishing content bytes.
- The OSS CLI can configure, inspect, and remove route password protection with
  one command per operator intent and a secret-free typed result.
- CLI password input is hidden and confirmed on TTY or read only from explicit
  stdin; no password flag or positional password exists.
- Anonymous GET/HEAD without a current password session returns challenge HTML
  and causes no protected R2 object read.
- An incorrect password returns a coarse error and no object metadata.
- A correct password produces a host-only opaque cookie and returns to the
  original path/query.
- The cookie unlocks only the matching policy scope and current version.
- Rotation/removal invalidates prior cookies immediately.
- Password-protected HTML and assets are not stored in shared cache.
- Existing public, protected-link, and private behavior remains unchanged.
- No plaintext password, verifier, raw session, or secret-derived material is
  exposed through manifests, APIs, logs, audit, or browser URLs.
