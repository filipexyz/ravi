---
id: console/pages/app-gateway
title: "Pages App Gateway v1"
kind: feature
domain: console
capability: pages
feature: app-gateway
tags:
  - ravi-pages
  - connectors
  - identity
  - apps
  - installation
owners:
  - ravi-console
status: draft
normative: true
---

# Pages App Gateway v1

## Intent

A Ravi Page with a human viewer session can present a short-lived **viewer assertion** to a **workspace installation** so that installation may run an allowlisted **Ravi App** operation. Console authorizes mint and owns the **target registry**. Console is **not** on the app invoke hot path.

This wedge treats three concepts as distinct forever in v1:

| Concept | Meaning |
| --- | --- |
| **App** | Stable contract (`ravi.app.json` + App Router ops). The "porta" to a service. |
| **Installation (executor)** | Where the App Router runs. Local Mac today; managed / cloud / self-host later. Same registry field; location is pluggable. |
| **Console** | Governance: audience/target registration, membership, release `uses`, JWKS issuer. |

Ravi becomes the IdP of this path via existing Pages viewer assertions (`raviUserId` / `raviOrgId`). This SPEC does not replace `console/pages/viewer-assertions`; it binds those assertions to **app gateway targets**.

## Related

Normative siblings (do not duplicate their contracts here):

- `console/pages/viewer-assertions` — mint, JWKS, JWT claims, TTL, actor `human_viewer`
- `console/pages/connectors` — host bridge `/_ravi/connectors/{catalog,exec}`, release `uses`
- `console/ravi-link` — optional Console user ↔ local `contact_id` binding
- `console/auth/local-ravi-link` — CLI enroll / installation identity
- `console/ravi-control` — installations as executors; apps stay local ownership
- OSS `apps`, `apps/manifest`, `apps/router` — App Router is the only launcher

**Explicit non-transport for v1 HTTP app invoke:** `console/event-plane` (Control remote-ops only; not a generic HTTP app proxy). App invoke uses its own rendezvous, the **ExecutorRelay** (see Transport).

## Locked decisions (v1)

| Decision | Choice |
| --- | --- |
| Invoke path | **Path A — assertion-first.** Workspace verifies JWKS; Console off invoke hot path. Path B (Console-brokered `ravi.apps.invoke` over relay) is out of v1. |
| Registry | Sibling table **`pages_app_gateway_targets`** (not reuse of viewer-assertion audiences alone; not aud-only). |
| Discovery | **Catalog slice from the registry** projected into the Pages connectors catalog for that site/release. Not a static page manifesto alone; not a Control mirror of `ravi apps list`. |
| Ravi Link | **Optional.** `raviUserId` from the assertion is enough to authorize v1 invoke. Link is used only when the installation must map to a local `contact_id`. |
| Listener | **OSS SDK HTTP gateway** (or equivalent installation-local edge) on the target installation. Verifies assertion, then App Router. It stays bound to loopback; it is reached only through the installation's own outbound relay connection. |
| Transport | **Executor always dials out.** Every installation kind (local Mac, managed, self-host) opens an outbound WSS to one Cloudflare Durable Object per installation (`ExecutorRelay`). Pages call `/_ravi/apps/*` on their own origin; the Pages Worker routes to that relay. No installation is ever dialed directly and no installation exposes a public listener. |
| Target policy delivery | **Signed target grant.** Console signs each active target row; the Pages Worker attaches the grant to every invoke; the installation verifies the signature. No registry sync to the installation. |
| Relay authority | Pages Worker and ExecutorRelay may only **refuse early**. They never authorize. The installation is the only party that allows an invoke. |
| Org scope | **Same-org only.** Site org must equal installation org. |
| Actor | **`human_viewer` only.** No agent / service / password actors in v1. |
| Executor location | Registry stores `installation_id` as an **abstract** executor id. Local today; cloud and self-host are Future (same field, new installation kinds). |

## Non-goals

- Merging installation/executor tables or UI with `ravi.app.json` apps
- Console proxying app business logic or holding workspace session cookies on the invoke path
- Org-wide NATS, generic reverse proxy, arbitrary shell, blanket public SDK gateway
- OAuth "Connect Ravi"; agent/`aud` wildcards; refresh tokens; OIDC code exchange for apps
- Auto-publishing every local app into every Page
- Mutating / destructive app ops without a later step-up design
- Multi-installation fan-out; cross-org federation (see Future)
- Temporal or any workflow engine as part of this identity wedge
- Putting assertion JWTs in HTML, cookies, or the operator toolbar
- Replacing App Router, child contexts, or OSS permission providers

## Actors

| Actor | Role |
| --- | --- |
| **human_viewer** | Pages session from claim code; only v1 caller |
| **Page (untrusted JS)** | Calls host bridge; never holds CLI/WorkOS/session secrets |
| **Pages Worker** | Same-origin `/_ravi/connectors/*`; forwards session + Origin to Console |
| **Console** | Registry CRUD, mint AuthZ (via viewer-assertions), catalog slice, audit |
| **Installation (executor)** | Owns App Router + local permission providers; runs the listener |
| **Ravi App** | Manifest + CLI ops; launched only by App Router under child context |

## Sequence (v1)

```text
1. Operator registers a pages_app_gateway_targets row on the site
   (aud, installation_id, app_id, operations[], origins[]).
2. Publisher ships a Page whose release uses includes at least
   ravi.identity.assertion (and any catalog ids exposed for discovery UX).
3. Viewer signs in → __Host-ravi_page_session.
4. Page discovers allowlisted targets via connectors catalog slice
   (registry projection for this site + release).
5. Page: POST /_ravi/connectors/exec
     { id: "ravi.identity.assertion", input: { aud: "<target.audience>" } }
6. Console mint — same AuthZ order as viewer-assertions, plus:
   aud must match an active pages_app_gateway_targets row for this site;
   Origin must be on that row's origins; installation same-org and active.
7. Page: POST /_ravi/apps/<appId>/<operation> on its own origin
     Authorization: Bearer <assertion>, JSON body.
8. Pages Worker: same-origin check; verifies the assertion against cached
   JWKS; loads the signed target grant for (site, aud) from its edge store;
   refuses early when app/op is not on the grant; forwards to
   ExecutorRelay[installation_id] with assertion + grant + body.
9. ExecutorRelay: if the installation socket is not connected, answers
   app_gateway_executor_offline immediately; otherwise sends an apps.invoke
   frame over the installation's outbound WSS.
10. Installation verifies JWKS + iss/aud/actor/ttl (viewer-assertions contract)
    and the target grant signature/expiry/binding;
    optionally resolves ravi_actor_bindings if Link mapping is needed;
    re-checks local Permission Provider / use|execute app:<id>;
    App Router runs only an operation listed on the grant;
    returns JSON back through the relay to the Page.
```

Console never receives the app operation payload on the hot path. Console is called for mint and for relay connection tickets (per connection, not per invoke). A Page MAY reuse one assertion for many invokes of the same target until it expires, so mint happens about once per TTL per viewer and audience, not once per invoke.

## Transport (ExecutorRelay)

The rendezvous between Pages and installations is a Cloudflare Durable Object class, `ExecutorRelay`, with exactly one instance per `installation_id`. It lives with the Pages Worker deployment so `/_ravi/apps/*` stays same-origin with the Page.

Rules:

- **Dial-out only.** The installation opens `wss` to the relay with a short-lived **connection ticket** signed by Console (audience `ravi-executor-relay`, bound to `installation_id` and the installation's organization, expiry minutes, not hours). The relay verifies the ticket signature locally. The installation renews by reconnecting with a fresh ticket.
- **One live socket per installation.** A new authenticated connection replaces the previous one. WebSocket Hibernation is used so idle installations cost nothing between invokes.
- **No authority.** The relay MUST NOT mint, widen, or cache authorization. It forwards only `apps.invoke` request/response frames for its own `installation_id`. It does not interpret app payloads and does not log bodies or assertions.
- **No storage.** The relay holds no durable business state. A dropped socket fails in-flight invokes with `app_gateway_executor_unavailable`; nothing is replayed.
- **Typed frames.** `apps.invoke` carries `{ requestId, appId, operation, assertion, grant, body }` (`requestId` is generated by the Pages Worker per incoming invoke, never taken from the Page); the answer is `{ requestId, status, body }` or `{ requestId, error }`. Arbitrary HTTP tunneling, headers passthrough, and non-app frames are refused.
- **Limits (v1).** Request and response bodies up to 1 MiB (larger payloads by Ravi Artifact reference, later); 30 s per invoke; rate limits per site and per organization using the existing Durable Object rate-limit pattern. Streaming responses are Future.
- **Provider boundary.** Cloudflare is a deployment choice. The ticket, frame, and grant formats are Ravi-owned and MUST NOT expose Cloudflare ids to installations or Pages.

Relationship with `console/event-plane`: separate in v1. Ravi Control keeps its own relay and its own grants. Merging both onto one installation connection with separate channels is Future and requires its own decision.

## Target grant

Console signs each active `pages_app_gateway_targets` row as a compact JWS (`typ: ravi-app-target+jwt`, ES256) with:

| Claim | Value |
| --- | --- |
| `iss` | Console issuer origin (same as viewer assertions) |
| `aud` | The target `audience` string |
| `site`, `project`, `raviOrgId` | Site, its project, and the site's organization |
| `installation` | Target `installation_id` |
| `app` | Target `app_id` |
| `operations` | Target operation ids |
| `origins` | Target origins |
| `iat`, `exp` | Validity of a few hours; Console renews before expiry |
| `jti` | Unique id |

Signing uses a key family separate from viewer assertions (kid prefix `pages-app-target-*`), published on the same public JWKS endpoint. On registry create/replace Console pushes the grant to the Pages Worker edge store keyed by `(site, aud)`; on delete/revoke Console removes it. Revocation is immediate at the Worker and bounded by `exp` at the installation.

## Target registry

Site-scoped, same tightness as viewer-assertion audiences (site → project → site's organization).

Table name: **`pages_app_gateway_targets`**.

Each active row stores:

| Field | Rule |
| --- | --- |
| `audience` | Exact `aud` string (no wildcards). May equal a viewer-assertion audience string when the operator intends the same API face; still a separate row family. |
| `installation_id` | Target executor. Must belong to the **site's** organization and be active. |
| `app_id` | Exact OSS app id (`ravi.app.json`). |
| `operations` | Non-empty list of exact op ids. No `*`. |
| `origins` | One or more `https` origins (`https://host`, no path/query/userinfo/wildcard). Hostname must be the site's default host or an active Pages custom hostname for that site. |
| `status` | `active` \| `revoked` |

Console API (project read to list; project write to change):

```text
GET    /api/console/projects/:projectRef/pages/:siteRef/app-gateway-targets
POST   /api/console/projects/:projectRef/pages/:siteRef/app-gateway-targets
DELETE /api/console/projects/:projectRef/pages/:siteRef/app-gateway-targets/:targetId
```

POST body:

```json
{
  "audience": "https://apps.example.ravi.local/slides",
  "installationId": "...",
  "appId": "slides",
  "operations": ["create", "list"],
  "origins": ["https://demo.ravi.page"]
}
```

Repeating the same `(site, audience)` pair replaces the row's installation/app/ops/origins (or fails closed — implementation MUST pick one and document it in CHECKS; prefer replace for parity with viewer-assertion audiences).

The site detail screen exposes register/list/delete. It does not render assertion JWTs or app outputs.

## Mint binding

Mint remains `ravi.identity.assertion` per `console/pages/viewer-assertions`.

When `aud` is registered **only** as a viewer-assertion audience (customer backend), behavior is unchanged.

When `aud` is registered as an **app gateway target** (this SPEC):

1. All viewer-assertions mint checks still apply.
2. Additionally, the matching `pages_app_gateway_targets` row must be `active`, Origins must match, and `installation_id` must be same-org and active.
3. JWT claims stay exactly as viewer-assertions (no `appId` / `operation` claims in v1). The installation enforces app/op from its local copy of policy **and** MUST refuse ops not on the registry row it trusts for that `aud` (see Installation verify).

If the same `aud` string exists in both registries for one site, mint succeeds only when **both** origin checks pass; installations still enforce app/op from the gateway target row. Prefer operators not dual-registering the same `aud`; Console UI SHOULD warn.

## Discovery (catalog slice)

Pages connectors catalog for a site/release **includes a projected slice** of active `pages_app_gateway_targets` for that site.

Requirements:

- Projection is derived from the registry + release allowlist context; it is not a live `ravi apps list` from the installation.
- Each projected entry exposes at least: `audience`, `appId`, `operations`, and a stable catalog id namespace under `ravi.apps.*` for UX (read-only metadata). Exact catalog id spelling is an implementation detail documented in CHECKS; it MUST NOT imply Console will proxy invoke.
- Entries absent from the registry MUST NOT appear.
- Curated platform fallback MUST NOT auto-include app gateway entries (same posture as `ravi.identity.assertion`).

Page JS may still hardcode a known `aud`; discovery is for governed UX, not a security boundary (mint + installation verify are).

## Installation verify and invoke

The installation-local listener (OSS SDK gateway edge or successor):

1. Fetches Console JWKS and verifies the compact JWT per viewer-assertions (issuer, audience, ES256, `actor=human_viewer`, `sub=raviUserId`, TTL 60). Reusing an unexpired assertion for several invokes, including concurrent ones, is allowed. Duplicate-request protection is per invoke, not per assertion: the installation keeps seen `requestId` values (Worker-generated, unique per invoke) for the assertion TTL and answers a repeated `requestId` without running the operation again. One-use assertions are Future, together with write ops and step-up.
2. Verifies the target grant from the frame: signature on Console JWKS, not expired, `installation` equals itself, `aud` equals the assertion `aud`, `site`/`project`/`raviOrgId` equal the assertion's. Missing or invalid grant fails closed.
3. Requires requested `app_id` + `operation` to be on the grant.
4. Maps `raviUserId` (+ optional Ravi Link `contact_id`) to a local principal.
5. Re-checks local Permission Provider / `use|execute app:<id>` before spawn.
6. Invokes **only** via App Router under a child context.
7. Returns a JSON projection to the caller. Does not accept Console session cookies as auth for this path.

Ravi Link is optional: if no binding exists, the installation MAY still authorize from `raviUserId`/`raviOrgId` when local policy allows; it MUST NOT invent a contact.

## AuthZ order (mint)

Mirror viewer-assertions + connectors host, then gateway extras:

1. Pages session for this site host (`__Host-ravi_page_session`).
2. Active membership in the **site's** organization and project read on the site's project.
3. Release `uses` contains `ravi.identity.assertion` at the snapshotted revision.
4. Session actor is `human_viewer` (claim-code session); refuse capture / password-only.
5. `aud` registered; browser `Origin` allowed; host match.
6. **App gateway:** matching `pages_app_gateway_targets` row active; installation same-org and active.
7. **Workspace (not Console):** local Permission Provider + App Router before spawn.

## Errors

Reuse viewer-assertions and connectors codes where they apply. Additional:

| Code | When |
| --- | --- |
| `app_gateway_target_unknown` | `aud` not an active gateway target for this site |
| `app_gateway_origin_forbidden` | Origin missing or not on the target row |
| `app_gateway_installation_forbidden` | Installation missing, inactive, or wrong org |
| `app_gateway_operation_forbidden` | Requested op not on the target row (installation) |
| `app_gateway_app_forbidden` | Requested app not on the target row (installation) |
| `app_gateway_grant_invalid` | Target grant missing, expired, or not bound to this installation/assertion |
| `app_gateway_executor_offline` | No live installation connection on the ExecutorRelay |
| `app_gateway_executor_unavailable` | Connection dropped or invoke exceeded 30 s |
| `app_gateway_payload_too_large` | Request or response body above the v1 limit |

## Future (non-normative for v1)

- **Portable executors:** same `installation_id` field; managed Firecracker / cloud / self-host installation kinds; App remains the stable porta (e.g. Thiago's slides agent hosted remotely).
- **Org federation:** guest claims, trust links, sharedContext allowlist; still no blank disk share.
- **Agent callers:** separate actor + narrower grants after human_viewer path is proven.
- **Secure inter-agent file sharing:** artifact grants (object store / R2) with short-lived capability URLs bound to `raviUserId`/`raviOrgId`/app/op — not NFS/shared filesystem.
- **Relay convergence:** carry Ravi Control (`console/event-plane`) and app invoke on one installation connection with separate channels and separate authorities.
- **Streaming responses** over the ExecutorRelay for agent-style apps.
- **Path B:** Console-brokered typed invoke only if product UX requires it; must not weaken Path A.
- **Write ops + step-up:** after read-only ops are stable.
- **OSS skills** documenting verify + App Router invoke, published after Console validation.

## Acceptance (draft)

- [ ] Registry CRUD on site; no wildcards; same-org installation check
- [ ] Mint for a gateway `aud` requires active target + origin + human_viewer
- [ ] Catalog slice shows only active registry rows; not curated-implicit
- [ ] Installation refuses ops/apps off the target row even with a valid JWT
- [ ] Console is not on the invoke HTTP path (no session proxy)
- [ ] Installation reaches the relay only by outbound WSS with a Console connection ticket; no public listener
- [ ] Offline installation returns `app_gateway_executor_offline` without waiting for a timeout
- [ ] Pages Worker and ExecutorRelay refusing is never sufficient to allow: a forged or missing grant is refused by the installation
- [ ] Invoke is same-origin on `/_ravi/apps/*`; no CORS path to an installation
- [ ] Link absence does not block mint; Link absence only affects local contact mapping
- [ ] Event-plane is unused for this path
- [ ] SPEC id `console/pages/app-gateway`; path `.ravi/specs/console/pages/app-gateway/SPEC.md`
