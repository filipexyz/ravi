---
id: console/pages/viewer-assertions
title: "Pages Viewer Assertion v1"
kind: feature
domain: console
capability: pages
feature: viewer-assertions
tags:
  - ravi-pages
  - connectors
  - identity
  - jwt
owners:
  - ravi-console
status: draft
normative: true
---

# Pages Viewer Assertion v1

## Intent

A Ravi Page that already has a human viewer's `__Host-ravi_page_session` can ask Console for a 60-second JWT and send that JWT to the customer's own backend. The backend verifies the JWT with Console's public JWKS. Console is not on the customer's request hot path.

This is a thin wedge. There is no OAuth app registry, no per-user scopes, no consent screen, and no authorization-code IdP.

## Issuer And JWKS

`iss` is the public Console origin:

```text
https://console.ravi.bot
```

Override only with `RAVI_PAGES_VIEWER_ASSERTION_ISSUER`. The value must be an `https` origin with no path, query, userinfo, or wildcard. The claim is that origin string exactly.

JWKS (public, unauthenticated):

```text
GET https://console.ravi.bot/api/public/pages/viewer-assertions/jwks
```

Response is `{ "keys": [ ... ] }` of ES256 (`P-256`) public keys, `use: "sig"`, `alg: "ES256"`. `Cache-Control: public, max-age=300`. Private key material is never published.

There is no OIDC discovery document in v1. Verifiers pin `iss` and this JWKS URL.

## Signing Keys

Assertions use a dedicated key family. Kids must match `pages-viewer-assertion-*`. Algorithm is ES256 only.

`RAVI_PAGES_VIEWER_ASSERTION_KEYS_JSON` is a JSON array:

```json
[
  {
    "kid": "pages-viewer-assertion-1",
    "alg": "ES256",
    "status": "active",
    "pkcs8Pem": "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
  }
]
```

Exactly one entry has `status: "active"` and a PKCS#8 P-256 private key. `status: "retired"` entries may carry `spkiPem` or `pkcs8Pem` so their public keys stay on the JWKS during rotation. Signing uses only the active key.

These keys are not the CLI HMAC secret (`RAVI_CLI_ACCESS_TOKEN_SECRET`) and not the Pages session secret (`RAVI_PAGES_AUTH_SESSION_SECRET` / `RAVI_PAGES_AUTH_TOKEN_SECRET`). If the assertion key is missing or not ES256 P-256, mint fails closed with `viewer_assertion_unavailable`.

## Audience Registry

Audiences are registered on the **site**, which is the tightest scope that matches Pages connectors (the site's project, and the site's organization). The same `aud` may be registered on more than one site. There is no wildcard audience and no wildcard origin.

Each row stores:

- `audience` — the exact `aud` string the customer's API expects
- `origins` — one or more `https` origins (`https://host`, no path, query, port, or wildcard)
- the site, its project, and the **site's** organization

An origin is accepted only when its hostname is that site's default hostname or an active Pages custom hostname for that site.

Console API, project read to list and project write to change:

```text
GET    /api/console/projects/:projectRef/pages/:siteRef/viewer-assertion-audiences
POST   /api/console/projects/:projectRef/pages/:siteRef/viewer-assertion-audiences
DELETE /api/console/projects/:projectRef/pages/:siteRef/viewer-assertion-audiences/:audienceId
```

POST body: `{ "audience": "...", "origins": ["https://demo.ravi.page"] }`. Repeating an audience on the same site replaces its origins.

The site detail screen in Console exposes the same register/list/delete actions. It does not render assertion JWTs.

The Ravi CLI uses the same registry through `/api/cli/projects/:projectRef/pages/:siteRef/viewer-assertion-audiences`. The HTTP contract and the intended `ravi pages assertion audiences` commands are in `cli/SPEC.md`. That surface does not mint assertions.

## Mint

Page JavaScript calls the existing host bridge. The action id must be on the release `uses` allowlist. It is **not** part of the curated platform fallback.

```js
const response = await fetch("/_ravi/connectors/exec", {
  method: "POST",
  credentials: "include",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    id: "ravi.identity.assertion",
    input: { aud: "https://api.customer.example" },
  }),
});
const { output } = await response.json();
const token = output.token;
```

The host envelope stays `{ ok, id, revision, output }`. `output` is exactly `{ token }`. The token is not copied into any other JSON field, cookie, HTML document, or operator toolbar inject.

Console rechecks, in order:

1. Pages session for this site host (`__Host-ravi_page_session`).
2. Active membership in the **site's** organization and project read on the site's project.
3. Release `uses` contains `ravi.identity.assertion` at the snapshotted revision.
4. Session actor is `human_viewer` (issued from a Pages claim code). Capture sessions (`metadata.source = pages.capture`) and any session without a claim code are refused. Password-only visitors use `__Host-ravi_page_password_session` and never satisfy (1).
5. `aud` is registered for this site and the browser `Origin` (forwarded by the Pages Worker after its same-origin check) is one of that registration's origins. Origin host must equal the site host that was resolved.

`raviOrgId` is the site row's organization id. Console's active-organization cookie is not an input to mint.

## JWT Claims

| Claim | Value |
| --- | --- |
| `iss` | Public Console issuer origin |
| `aud` | Registered audience string |
| `sub` | Same value as `raviUserId` |
| `raviUserId` | Ravi user id of the human viewer |
| `raviOrgId` | Ravi organization id of the site |
| `site` | Ravi site id |
| `project` | Ravi project id |
| `actor` | `"human_viewer"` |
| `jti` | Unique id |
| `iat` | Issued-at unix seconds |
| `exp` | `iat + 60` |

TTL is 60 seconds and is not configurable. There is no refresh token and no refresh endpoint.

These claim names are not issued: `consoleUserId`, `consoleOrgId`.

Header: `alg: ES256`, `typ: JWT`, `kid` of the active assertion key.

## Backend Verify

1. Fetch `GET {console-origin}/api/public/pages/viewer-assertions/jwks` and cache it for at most 5 minutes.
2. Verify the compact JWT with ES256 using that JWKS.
3. Require `iss` to equal `https://console.ravi.bot` (or the configured issuer) and `aud` to equal the exact audience string registered for the site. Reject wildcard audiences.
4. Require `exp - iat` to be 60, `actor` to be `human_viewer`, and `sub` to equal `raviUserId`.
5. Authorize the caller from `raviUserId`, `raviOrgId`, `site`, and `project`.
6. Do not call Console while handling the customer's API request.

Example (jose):

```ts
import { createRemoteJWKSet, jwtVerify } from "jose";

const jwks = createRemoteJWKSet(
  new URL("https://console.ravi.bot/api/public/pages/viewer-assertions/jwks"),
);

const { payload } = await jwtVerify(token, jwks, {
  issuer: "https://console.ravi.bot",
  audience: "https://api.customer.example",
  algorithms: ["ES256"],
});

if (payload.actor !== "human_viewer" || payload.sub !== payload.raviUserId) {
  throw new Error("unexpected viewer assertion");
}
if (payload.exp - payload.iat !== 60) {
  throw new Error("unexpected assertion ttl");
}
```

## Errors

| Code | When |
| --- | --- |
| `connector_session_required` | No Pages session cookie |
| `connector_unauthorized` | Session is missing, expired, or not valid for this site |
| `connector_not_allowlisted` | Release `uses` does not include the action |
| `connector_permission_required` | Membership or project read failed |
| `viewer_assertion_actor_forbidden` | Capture session, password-only visitor, or any non-human session |
| `viewer_assertion_audience_unknown` | `aud` is not registered on this site |
| `viewer_assertion_origin_forbidden` | Origin missing or not registered for that `aud` |
| `viewer_assertion_unavailable` | Signing keys or issuer are not configured |
| `payload_invalid` | `aud` or registry body is malformed, including any `*` |

## Non-Goals

- OIDC authorization-code login for customer backends
- Console proxying the customer's API
- Project API keys, agent callers, scopes, or consent
- OSS daemon or `ravi.bot` changes
- Putting the JWT in HTML, the operator toolbar, or a cookie
