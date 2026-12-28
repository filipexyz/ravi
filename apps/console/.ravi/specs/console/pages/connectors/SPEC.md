---
id: console/pages/connectors
title: "Ravi Pages Connectors"
kind: feature
domain: console
capability: pages
feature: connectors
tags:
  - ravi-pages
  - connectors
  - agents
  - catalog
  - host-bridge
  - platform-actions
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Pages Connectors

## Intent

Agents that build Ravi Pages MUST use one connector dialect:

1. discover actions from a versioned catalog;
2. declare an allowlist on the Page manifesto at publish;
3. execute at view time through a same-origin host bridge;
4. run as the **viewer** (Pages private session + Console membership), never
   as the publisher and never with publisher tokens.

The dialect is modeled after Claude Code Artifacts + MCP: publish-time tool
allowlist, view-time calls through the host, viewer-scoped credentials, and
tool schemas as the shared contract. The Page never sees tokens.

Two action classes live in **one** catalog:

- **platform** (`auth: platform`, `providerId: ravi`) — no OAuth. Auth is the
  viewer's Pages session plus current Console membership. First concrete
  actions: `ravi.projects.list` and `ravi.pages.sites.list`.
- **external** (`auth: oauth`) — existing OAuth vault at `link.ravi.so`
  (Google and later Slack, Notion, …). Tokens stay in the connector Worker.

This spec is the Pages-facing contract. The shared catalog field list lives
here and in `console/connectors/catalog`. When the two conflict, the more
restrictive rule wins.

## Status

This domain remains **draft**. The host catalog/exec for platform reads is
implemented. Oauth vault dispatch and the hub HTML Page are out of this
change.

## Boundary

Ravi Console owns:

- the curated, versioned action schema catalog;
- manifesto `uses` validation at publish;
- viewer authorization (Pages session + membership + project of the site);
- platform action dispatch to existing Console server helpers;
- oauth exec dispatch into the existing connector Worker;
- audit and coarse error codes.

The Pages Worker owns:

- reserved same-origin routes under `/_ravi/connectors/*`;
- forwarding the host-only Pages session to Console;
- refusing to serve connector responses from the public edge-manifest hot path.

The `ravi-connectors` Worker at `link.ravi.so` continues to own oauth token
custody and provider API execution. See `console/connectors`.

The Page JavaScript owns only:

- calling the host bridge with catalog action ids and validated input;
- rendering projected output.

The Page MUST NOT:

- hold or request OAuth tokens, CLI bearers, WorkOS cookies, or Pages session
  secrets;
- call `console.ravi.bot/api/cli/**`, `console.ravi.bot/api/console/**`, or
  `link.ravi.so/**` directly;
- invent ad-hoc URLs, capability strings, or provider scopes.

Open-source `ravi.bot` is out of this spec. No local daemon, NATS consumer, or
OSS catalog copy is defined here.

## Non-Goals

- Fake OAuth "Connect Ravi". Platform auth is Pages session + membership.
  There is no `ravi` OAuth client, no `link.ravi.so` grant for Ravi itself,
  and no Connect button that mints a Ravi refresh token into the vault.
- Dumping the full Console API or `console/action-registry` as connectors.
  The Pages catalog is a curated, versioned slice, not a types dump.
- Implementing the host BFF, Worker routes, or registry TypeScript in this
  spec change.
- Selecting an oauth connection by project or by publisher. Oauth
  connections belong to a person (`console/connectors/personal-connections`);
  a Page only ever uses the viewer's own connection.
- Implicit cross-project "all my Pages everywhere" as the default of
  `ravi.pages.sites.list`. Default platform reads stay scoped to the project
  of the current site. Explicit viewer-chosen `projectRef` (same org, viewer
  can access that project) is allowed for navigation.
- Password-visitor (`console/pages/password-access`) as a platform actor.
  Password sessions prove route access, not Console membership.
- OSS daemon / local inbox execution of Pages host-bridge actions.

## Related Specs

- `console/connectors` — oauth vault, proxy exec, token custody. Platform
  actions MUST NOT enter that vault.
- `console/connectors/catalog` — CLI/agent discovery for oauth actions; now
  also the shared catalog field list for platform + oauth.
- `console/provider-registry` — oauth provider ids, scopes, safety classes.
  `ravi` is **not** an OAuth provider.
- `console/action-registry` — Console HTTP/SDK/CLI action ids such as
  `console.pages.sites.list`. Backing implementation, not the Pages dialect
  id. See "Identity Mapping".
- `console/pages/private-auth` — viewer identity for platform exec.
- `console/pages/publish` — manifesto `uses` allowlist at publish.
- `console/pages` / `console/pages/routing` — reserved `/_ravi/*` namespace.
- `console/mcp-bridges` — MCP out to external LLM hosts. Unrelated to the
  in-page host bridge.

## One Catalog, Two Auth Classes

Every executable Pages connector action is one catalog entry.

```text
auth: platform | oauth
```

| | platform | oauth |
| --- | --- | --- |
| `providerId` | `ravi` | registry provider (`google`, …) |
| Connect / OAuth | none | vault at `link.ravi.so` |
| Credential | Pages session + membership | the viewer's own connection |
| Token visible to Page | never | never |
| Scope (v1) | project of the current site; optional viewer `projectRef` in the same org | the viewer's connection in the site's organization |
| Dispatch | Console server helper | connector Worker proxy |
| Missing setup | session/membership | `missingConnection` / `missingScopes` |

Oauth connections belong to a **person** (`scope_kind = 'user'`,
`project_id` NULL; `console/connectors/personal-connections`). At view time
the host looks up the **viewer's** own connection in the **site's
organization**, never the publisher's connection and never a connection
chosen by project.

Platform actions use membership + Pages session + project of the site. They
MUST NOT require a `provider_connections` row and MUST NOT call "Connect
Ravi".

## Unified Action Entry

A catalog action entry MUST include these required fields:

| Field | Type | Rule |
| --- | --- | --- |
| `id` | string | Stable public id. Platform: `ravi.<domain>.<entity>.<verb>`. Oauth: existing capability id (`gmail.message.send`). |
| `title` | string | Short human label. |
| `description` | string | Agent-facing description. Enough to choose the tool, not a tutorial. |
| `auth` | `"platform"` \| `"oauth"` | Dispatch class. |
| `providerId` | string | `ravi` for platform; registry provider id for oauth. |
| `class` | `"read"` \| `"write"` \| `"destructive"` | Safety class. Same vocabulary as `console/connectors/catalog`. |
| `inputSchema` | JSON Schema object | Additional properties forbidden unless explicitly open. |
| `outputSchema` | JSON Schema object | Projection schema. Fields outside it are dropped. |
| `requiredRoles` | string[] | Console roles allowed to exec (`member`, `admin`, `owner`, …). Empty means "any member with project read" only when `class` is `read`. |
| `requiredScopes` | string[] | Platform: Console/CLI capability keys such as `console.projects.read`. Oauth: Ravi capability ids, **not** raw provider scopes. |

An action MUST also include:

| Field | Type | Rule |
| --- | --- | --- |
| `revision` | integer ≥ 1 | Schema revision. Starts at 1. Breaking input/output change increments it. |
| `status` | `"implemented"` \| `"planned"` | Planned actions MUST NOT exec. |
| `requiresStepUp` | boolean | Default true when `class` is `destructive`. |

Oauth actions MUST include `connect` when they cannot exec without a grant:

```json
{
  "connect": {
    "connectionProviderId": "google",
    "requiredProviderScopes": ["https://www.googleapis.com/auth/gmail.readonly"],
    "resourceTypes": []
  }
}
```

Platform actions MUST omit `connect`. A catalog entry that sets
`auth: platform` and a non-empty `connect` is invalid.

Runtime projection fields MAY be added by catalog GET (not stored as the
action contract):

- `executable`
- `missingScopes` / `missingCapabilities` / `missingConnection` / `missingResource`
- `missingSession`
- `allowlisted` (true when the current release `uses` includes this id)

The catalog MUST NOT include:

- provider tokens, OAuth codes, refresh tokens, HMAC keys;
- WorkOS or Pages session secrets;
- raw provider response examples with PII;
- the full `console/action-registry` metadata dump (`handler`, HTTP paths,
  TanStack keys, internal auth envelopes);
- implementer notes such as `backedBy`. Each catalog GET action carries only
  the fields of "Unified Action Entry" (with `connect` for oauth) plus the
  runtime projection fields above.

Zod-equivalent schemas are acceptable in TypeScript registry code. The public
catalog contract is JSON Schema so agents and Page JS share one shape.

## Identity Mapping

Three id families exist. They MUST NOT be collapsed.

| Surface | Example | Owner |
| --- | --- | --- |
| Pages / agent dialect | `ravi.pages.sites.list` | this spec + catalog |
| Console action registry | `console.pages.sites.list` | `console/action-registry` |
| Oauth capability | `gmail.message.send` | `console/provider-registry` |

A platform catalog entry MAY cite a backing Console helper or registry
candidate in an implementation note (`backedBy`). That field is for Console
implementers, not for Page JS or agent prompts: catalog GET drops it, with
or without a Pages session.

Agents and Page JS MUST request Pages dialect ids (`ravi.*` or oauth
capability ids). They MUST NOT call registry HTTP paths or CLI URLs.

## Catalog Versioning

The catalog document MUST carry `schemaVersion` (integer, starts at 1).

Each action carries `id` + `revision`.

Publish MUST snapshot, onto the site release (or an immutable side record
keyed by release id):

```json
{
  "catalogSchemaVersion": 1,
  "uses": [
    { "id": "ravi.pages.sites.list", "revision": 1 }
  ]
}
```

Manifesto source form is `uses: string[]` of action ids. Console resolves
each id to the current implemented revision at publish and stores the
snapshot.

Exec MUST validate input and project output against the **snapshot** schemas,
not against a later live catalog revision. A live breaking change MUST NOT
silently change a published Page.

If an action id is later removed or marked incompatible, exec MUST fail
closed with `connector_capability_unsupported`.

## Page Manifesto Allowlist

At publish, the artifact/package manifesto MUST declare the connector
allowlist:

```json
{
  "uses": ["ravi.pages.sites.list"]
}
```

Rules:

- `uses` is an array of catalog action ids. Duplicates are ignored.
- Unknown, planned-only, or forbidden ids MUST fail publish
  (`payload_invalid` / `connector_capability_unsupported`).
- Empty `uses` or omitted `uses` means the Page cannot call the host bridge,
  except for the always-allowlisted `ravi.pages.theme.get` (below).
- `uses` is advisory at authoring time and **enforced** at exec. Build-time
  validation is a hint so agents fail fast; the host is the security boundary.
- `uses` MUST NOT contain secrets, tokens, or provider scopes.
- The finalize request MAY carry the same list as `publish.uses` instead of
  (or identical to) `packageManifest.uses`; `console/pages/publish` stores
  both forms the same way.
- User routes still MUST NOT claim `/_ravi/*`
  (`console/pages/publish`, `console/pages/routing`).

Publish finalization SHOULD record the resolved `{ id, revision }` snapshot
on the release as specified above. The public package manifest MAY keep the
string[] form; the release control record MUST keep the snapshot.

The host allowlist is the union of the `uses` of every route in the site's
active release. Each route contributes the snapshot stored on the artifact
version it serves, written by the ship that created that version. Publishing
or re-shipping route B (with other `uses`, or none) never removes ids that
route A still needs, concurrent ships on different routes keep each other's
ids, and a route stops contributing only when a release no longer serves its
version (route removed or re-shipped). When two routes snapshot the same id at
different revisions, the highest revision wins. When no active route has a
snapshot, the release gets the curated fallback. A release created without a
publish (route visibility change, release of an existing artifact version) is
read the same way, from its own routes.

Every release also allowlists the ids in `ALWAYS_ALLOWLISTED_ACTION_IDS`
(today only `ravi.pages.theme.get`), with or without a snapshot, at the
current catalog revision. An id a snapshot does list keeps the snapshot's
revision, so the revision rule above still applies to it. The always set holds
only platform reads outside the opt-in set: never a `ravi.bases.*` or
`ravi.salas.*` id and never `ravi.identity.assertion` (the catalog refuses to
load otherwise).

The publisher's identity is irrelevant to later exec. Allowlisting
`gmail.message.send` does not share the publisher's Gmail connection.

## Host Bridge Contract

Same-origin under the Pages host, reserved namespace:

```text
GET  /_ravi/connectors/catalog
POST /_ravi/connectors/exec
```

Normative enough to implement later. This is not a Worker/BFF implementation.

### Common rules

- Same-origin only. The Worker MUST reject a `Origin` / `Host` mismatch for
  the current Pages hostname (including active custom hostnames).
- Browser cookies (`__Host-ravi_page_session`) are the viewer credential.
  The Page JS MUST NOT read or write that cookie (`HttpOnly`).
- Responses MUST NOT include session secrets, claim codes, vault material,
  or OAuth tokens. The one exception is `ravi.identity.assertion`
  (`console/pages/viewer-assertions`): its `output` is exactly `{ token }`
  for a 60-second viewer JWT. That token MUST NOT be copied into HTML, the
  operator toolbar, or any other response field.
- Shared public cache MUST NOT store catalog or exec responses
  (`Cache-Control: private, no-store` or equivalent).
- These routes are **not** served from the edge-manifest hot path. Missing
  Console availability fails closed.
- CSRF: `SameSite=Lax` plus origin check. POST bodies are JSON.

### `GET /_ravi/connectors/catalog`

Default slice: the current release `uses` allowlist.

Useful query parameters:

| Param | Meaning |
| --- | --- |
| `ids` | Comma-separated action ids. MUST be a subset of `uses`. |
| `q` | Case-insensitive search over id/title/description. |
| `auth` | `platform` or `oauth`. |
| `class` | `read`, `write`, or `destructive`. |
| `executable` | `true` to hide actions the current viewer cannot run. |

Agents MUST prefer this slice / tool-search over downloading an unbounded
catalog. Console MAY cap the unfiltered catalog; it MUST still serve every
allowlisted id for the current release.

Response sketch:

```json
{
  "schemaVersion": 1,
  "siteId": "site_123",
  "projectId": "proj_123",
  "releaseId": "rel_123",
  "actions": [
    {
      "id": "ravi.pages.sites.list",
      "title": "List Pages sites",
      "description": "List Pages sites in this project that the viewer can read.",
      "auth": "platform",
      "providerId": "ravi",
      "class": "read",
      "revision": 1,
      "status": "implemented",
      "requiresStepUp": false,
      "requiredRoles": [],
      "requiredScopes": ["console.projects.read"],
      "inputSchema": { "type": "object" },
      "outputSchema": { "type": "object" },
      "allowlisted": true,
      "executable": true,
      "missingSession": false
    }
  ]
}
```

Unauthenticated catalog GET MAY return allowlisted action metadata with
`executable: false` and `missingSession: true` so a public Page can render a
sign-in affordance. It MUST NOT return another viewer's connection state.

### `POST /_ravi/connectors/exec`

```json
{
  "id": "ravi.pages.sites.list",
  "input": {}
}
```

Success:

```json
{
  "ok": true,
  "id": "ravi.pages.sites.list",
  "revision": 1,
  "output": { "items": [] }
}
```

The host MUST:

1. Authenticate the Pages session when the action requires a viewer
   (`auth: platform` always; `auth: oauth` always).
2. Re-check current membership and project access
   (`console/pages/private-auth`).
3. Confirm `id` is in the current release allowlist snapshot.
4. Confirm the action is `implemented`.
5. Validate `input` against the snapshot `inputSchema`.
6. Dispatch by `auth` (below).
7. Project the result through the snapshot `outputSchema`.
8. Audit a safe exec/denial event.

Double validation:

- **Hint at build / publish:** manifesto `uses` checked against the catalog;
  agents SHOULD also typecheck sample calls against `inputSchema`.
- **Enforce at exec:** allowlist + snapshot schema + auth + membership.
  Publish-time success is not sufficient to exec.

### Error codes

Reuse and extend the coarse connector list. New Pages-host codes:

| Code | When |
| --- | --- |
| `connector_unauthorized` | No/invalid session or origin mismatch. |
| `connector_session_required` | Action needs a Pages session; viewer is anonymous. |
| `connector_not_allowlisted` | `id` not in this release `uses`. |
| `connector_permission_required` | Membership/role/scope missing. |
| `connector_missing_connection` | The viewer has no live oauth connection for this provider. |
| `connector_capability_unsupported` | Unknown, planned, or retired id. |
| `connector_stepup_required` | Destructive oauth/platform write needs step-up. |
| `payload_invalid` | Input fails snapshot schema. |
| `connector_rate_limited` | Per-viewer / per-site / per-org ceiling. |
| `connector_unavailable` | Control plane or vault unavailable. |

Errors MUST be coarse. They MUST NOT leak other organizations' sites,
connection ids the viewer cannot see, or provider payloads. The error body is
`{ "error": "<code>" }`; the only extra fields are the `ravi.bases.*`
details in "Bases error bodies" below.

## Dispatch Rules

```text
Page JS
  -> GET/POST https://{site-host}/_ravi/connectors/*
  -> Pages Worker (reserved namespace, session cookie)
  -> Console control plane (BFF; future)
       -> auth: platform  => existing Console server helpers
       -> auth: oauth     (HMAC/internal call to the link.ravi.so proxy
                             using the viewer's own connection)
```

### Platform

1. Resolve viewer user + organization from the Pages session.
2. Resolve the site and its project.
3. Confirm the viewer currently has project access (`read` for `class: read`).
4. Ignore any publisher identity, CLI bearer, or leftover Console cookie.
5. Call the backing server helper with a workspace built from the **viewer**.
6. Never read `connector_credentials`.

A public Page that allowlists a platform action still requires a Pages
session to exec. The Worker SHOULD start `console/pages/private-auth` when
`connector_session_required` is returned to a browser navigation; XHR/fetch
callers receive the coarse JSON error and the Page may send the viewer to
auth start with a signed return target.

Password-visitor sessions MUST NOT satisfy platform actions.

### External (oauth)

1. Same viewer + site project resolution as platform.
2. Load the viewer's active user connection for
   `(organization=site.organization, user=viewer, provider)`: the default
   connection, else the newest active one.
3. Exec through the existing connector proxy
   (`console/connectors` "Proxy Execution", `console/connectors/catalog`
   "Execution Preflight").
4. Failure modes stay `connector_missing_connection`,
   `connector_permission_required`, `connector_reauth_required`,
   `connector_stepup_required`.
5. The publisher's connection MUST NOT be selected, even if the viewer has
   none.

Vercel still MUST NOT decrypt vault rows. The Pages host BFF asks the
connector Worker to exec; it does not become a second token custodian.

## Agent Efficiency Rules

- Discover via catalog slice / `q` / `ids`. Do not embed the full Console
  API surface in the agent context.
- Declare `uses` as the smallest allowlist that satisfies every Page on the
  host: the snapshot is per site release, and a release carries all active
  routes.
- Generate Page JS that calls only `/_ravi/connectors/exec` with catalog ids.
- Do not hardcode `https://console.ravi.bot/api/cli/...` or
  `https://link.ravi.so/cli/exec/...` in Page JS.
- Treat publish-time schema checks as hints; assume the host will enforce.
- Prefer `class: read` actions. Write/destructive allowlisting is a
  product decision and still needs exec-time role + step-up.
- When catalog returns `missingSession` or `missingConnection`, tell the
  viewer to sign in or connect. Do not invent a parallel OAuth popup to
  `accounts.google.com`.

## First Platform Actions

### `ravi.projects.list`

List Console **projects** the viewer can access in the **current
organization** (the org bound on the Pages session). Used so a hub Page can
offer project navigation before calling `ravi.pages.sites.list`.

| Field | Value |
| --- | --- |
| `id` | `ravi.projects.list` |
| `title` | List Console projects |
| `description` | List Console projects the viewer can access in the current organization. |
| `auth` | `platform` |
| `providerId` | `ravi` |
| `class` | `read` |
| `revision` | `1` |
| `status` | `implemented` |
| `requiresStepUp` | `false` |
| `requiredRoles` | `[]` (any member who can read at least one project) |
| `requiredScopes` | `["console.projects.read"]` |
| `connect` | omitted |

**Backing implementation:**

| Layer | Path |
| --- | --- |
| Server helper | `listProjects` in `src/server/console/read-model.ts` |
| Access filter | `listAccessibleProjectRecords` in `src/server/console/project-access.ts` |
| CLI route | `GET /api/cli/projects` in `src/app/api/cli/projects/route.ts` |
| Console route | `GET /api/console/projects` via `src/app/api/console/[[...segments]]/route.ts` |

Do not invent a second project-access path. The host builds a viewer
workspace from the Pages session and calls `listProjects`. `limit` is
applied as a host-side slice; the backing helper has no offset/limit.

#### Input schema (revision 1)

```json
{
  "$id": "ravi.projects.list.input.1",
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "limit": {
      "type": "integer",
      "minimum": 1,
      "maximum": 100,
      "default": 50
    }
  }
}
```

#### Output schema (revision 1)

Tight projection. Drop org ids, member counts, artifact counts, and
operator fields.

```json
{
  "$id": "ravi.projects.list.output.1",
  "type": "object",
  "additionalProperties": false,
  "required": ["items"],
  "properties": {
    "items": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["id", "slug", "name"],
        "properties": {
          "id": { "type": "string" },
          "slug": { "type": "string" },
          "name": { "type": "string" },
          "description": { "type": "string" }
        }
      }
    }
  }
}
```

### `ravi.pages.sites.list`

List Pages **sites** in the current site's project that the viewer may read.
Optional `projectRef` lets the same viewer list sites in another project
they can already access in this organization.

| Field | Value |
| --- | --- |
| `id` | `ravi.pages.sites.list` |
| `title` | List Pages sites |
| `description` | List the viewer's readable Pages sites in this project (slug, hostname, visibility, status). |
| `auth` | `platform` |
| `providerId` | `ravi` |
| `class` | `read` |
| `revision` | `1` |
| `status` | `implemented` |
| `requiresStepUp` | `false` |
| `requiredRoles` | `[]` (any member who can read the project) |
| `requiredScopes` | `["console.projects.read"]` |
| `connect` | omitted |

**Backing implementation:**

| Layer | Path |
| --- | --- |
| Server helper | `listPageSitesForProject` in `src/server/console/pages.ts` |
| Console read model | `listPageSites` in `src/server/console/read-model.ts` |
| CLI route | `GET /api/cli/projects/:projectRef/pages` in `src/app/api/cli/projects/[projectRef]/pages/route.ts` |
| Console route | `GET /api/console/projects/:projectRef/pages` via `src/app/api/console/[[...segments]]/route.ts` |
| Registry candidate | `console.pages.sites.list` in `console/action-registry/current-api-inventory` |
| Summary type | `PageSiteSummary` in `src/features/console/types.ts` |

Default: the host binds the project from the current site. Page JS MAY
pass optional `projectRef` (project id or slug) to list sites in another
project the **viewer** can access in the **same organization**. This is
explicit navigation, not publisher-wide visibility.

When `projectRef` is omitted, authorization MUST match the helper: missing
project or missing project `read` returns an empty list (or a coarse
not-found), never another tenant's sites. Prefer empty `items` for
"no access / no sites" on this default read so Pages do not grow a
tenant-oracle.

When `projectRef` is set, the host MUST resolve it with the existing
viewer project-access helper (`findAccessibleProjectRecord` / equivalent)
in the session organization. If the viewer cannot read that project, exec
MUST fail closed with `connector_permission_required`. Do not distinguish
missing vs forbidden. A foreign `projectId` field remains rejected
(`payload_invalid`).

Adding optional `projectRef` is a compatible revision-1 extension
(existing `{}` inputs stay valid). Do not bump `revision` unless a later
change breaks input or output.

#### Input schema (revision 1)

```json
{
  "$id": "ravi.pages.sites.list.input.1",
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "limit": {
      "type": "integer",
      "minimum": 1,
      "maximum": 100,
      "default": 50
    },
    "projectRef": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    }
  }
}
```

Zod-equivalent:

```ts
z.object({
  limit: z.number().int().min(1).max(100).optional().default(50),
  projectRef: z.string().trim().min(1).max(200).optional(),
}).strict();
```

#### Output schema (revision 1)

Projected. Do not dump the full `PageSiteSummary` (no internal route maps
beyond a count, no extra operator fields).

```json
{
  "$id": "ravi.pages.sites.list.output.1",
  "type": "object",
  "additionalProperties": false,
  "required": ["items"],
  "properties": {
    "items": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "id",
          "slug",
          "defaultHostname",
          "defaultVisibility",
          "status",
          "updatedAt"
        ],
        "properties": {
          "id": { "type": "string" },
          "slug": { "type": "string" },
          "defaultHostname": { "type": "string" },
          "defaultVisibility": {
            "type": "string",
            "enum": ["public", "private", "protected_link", "password"]
          },
          "isDefault": { "type": "boolean" },
          "status": {
            "type": "string",
            "enum": ["active", "disabled"]
          },
          "activeReleaseId": { "type": ["string", "null"] },
          "routeCount": { "type": "integer", "minimum": 0 },
          "updatedAt": { "type": "integer" }
        }
      }
    }
  }
}
```

Zod-equivalent:

```ts
z.object({
  items: z.array(z.object({
    id: z.string(),
    slug: z.string(),
    defaultHostname: z.string(),
    defaultVisibility: z.enum(["public", "private", "protected_link", "password"]),
    isDefault: z.boolean().optional(),
    status: z.enum(["active", "disabled"]),
    activeReleaseId: z.string().nullable().optional(),
    routeCount: z.number().int().nonnegative().optional(),
    updatedAt: z.number().int(),
  }).strict()),
}).strict();
```

`deleted` site status from the read model MUST be omitted from `items`.

### Sibling: `ravi.pages.published.list`

Natural sibling for a Page that lists **published routes/URLs** rather than
site records.

| Field | Value |
| --- | --- |
| `id` | `ravi.pages.published.list` |
| `auth` | `platform` |
| `providerId` | `ravi` |
| `class` | `read` |
| `revision` | `1` |
| `requiredScopes` | `["console.projects.read"]` |

Input MAY include the same optional `projectRef` as `ravi.pages.sites.list`,
with the same default (current site project) and the same fail-closed
viewer/org check.

**Backing implementation:**

| Layer | Path |
| --- | --- |
| Server helper | `listPublishedPages` in `src/server/console/read-model.ts` |
| CLI route | `GET /api/cli/projects/:projectRef/pages/published` in `src/app/api/cli/projects/[projectRef]/pages/published/route.ts` |
| Console route | `GET /api/console/projects/:projectRef/published-pages` |
| Summary type | `PublishedPageSummary` in `src/features/console/types.ts` |

Output MUST be a projection (path, title, urls, visibility, updated
metadata). It MUST NOT include unread comment internals, raw thumbnail
storage keys, or artifact object keys. Full JSON Schema is deferred to the
implementation spike; the action id and backing paths are locked so agents
do not invent a third list verb.

v1 "Page that lists my Pages" SHOULD use `ravi.pages.sites.list`. Use
`ravi.pages.published.list` when the Page needs route URLs, not site
records.

### `ravi.pages.theme.get`

The theme the page kit runtime refreshes on private routes
(`console/library` themes, the page kit's `kit.theme.live`).

| Field | Value |
| --- | --- |
| `id` | `ravi.pages.theme.get` |
| `auth` | `platform` |
| `providerId` | `ravi` |
| `class` | `read` |
| `revision` | `1` |
| `requiredScopes` | `["console.projects.read"]` |
| `backedBy` | `pagesThemeForProject` (`src/server/console/widgets/live-theme.ts`) |

- Input is `{}`, strict (any key is `payload_invalid`). The theme is always
  the one of the **site's** project; there is no `projectRef`.
- Output is `{ hash, css, locale, version, ref }` (the effective theme: the
  project's pointer, else the organization's, at the item's current published
  version; `hash` is the sha256 of `css`, `ref` is `org/<slug>` or
  `<project>/<slug>`) or `{ none: true }` when neither pointer applies
  (archived items count as no pointer). A version that no longer compiles is
  `503 connector_unavailable`, so the page keeps the theme it shipped with.
- Always allowlisted (see Page Manifesto Allowlist): it works without being in
  `uses`, and the catalog GET lists it as allowlisted on every release. The
  page kit may still declare it; that only pins its revision.
- Same session rules as the other platform reads: a Pages session for this
  site with current membership and project read. It does not need a
  `human_viewer` session (a capture session reads it too) and is not a Bases
  action, so the Bases admission and `describe` revision rules are unchanged.
- The compile is cached in memory per theme version id (versions are
  immutable). Audits record the id, revision and outcome, never the CSS.

### Bases actions

`console/bases` owns these platform actions, their admission rules, and the
view policy behind them. Bases has no end-user Console UI (the Console only
has a read-only operator screen): tables, boards, forms, dashboards, and
charts are Pages that agents generate on top of views with these actions. A view is the access contract (projection, mandatory filter,
principals); a Page can do through a view exactly what the view grants the
viewer, and nothing else.

| id | class | input | output |
| --- | --- | --- | --- |
| `ravi.bases.views.describe` | read | `{ viewId }` | `{ id, baseId, name, description, layout, version, columns, capabilities, valid }` |
| `ravi.bases.views.query` | read | `{ viewId, filter?, sort?, limit?, cursor?, search? }` | `{ columns, rows: Row[], nextCursor, users }` |
| `ravi.bases.views.version` | read | `{ viewId }` | `{ fingerprint }` |
| `ravi.bases.views.rows.get` | read | `{ viewId, rowId }` | `Row & { users }` |
| `ravi.bases.views.rows.create` | write | `{ viewId, values, body?, idempotencyKey }` | `{ rowId, version }` |
| `ravi.bases.views.rows.update` | write | `{ viewId, rowId, values, body?, expectedVersion, idempotencyKey }` | `Row` |
| `ravi.bases.views.rows.archive` | write | `{ viewId, rowId, expectedVersion }` | `{ rowId, version }` |
| `ravi.bases.charts.data` | read | `{ chartId }` | `{ chart, groups, fields, suppressedGroups, users }` |

All are revision 1. Inputs are strict (unknown keys are `payload_invalid`);
`viewId`, `rowId`, and `chartId` are UUIDs. The catalog entry carries the full
JSON Schemas. A `views.query` `filter` that breaks the filter grammar (unknown
operator, unknown node key, malformed node, depth or size) is checked by the
Bases service and is `400 invalid_filter`, as on every Bases surface.

- `Row` is `{ rowId, version, values, body? }`. `values` holds only the view's
  projected columns, keyed by column key; empty cells are omitted. `body` is
  present in `rows.get`, `rows.update`, and `version_conflict` `current` when
  the view projects it; `query` rows never carry it (call `rows.get` for the
  body). A viewer the view admits only to write (no row read) gets
  `{ rowId, version, values: {} }` from `rows.update` and in `current`.
- `users` maps the user ids referenced by `person`, `created_by`, and
  `updated_by` values in the returned rows to `{ id, displayName, avatarUrl }`.
- `describe` returns the view's public shape: `columns` are
  `{ key, name, type, config, required }` and `capabilities` are the viewer's
  own `{ read, aggregateOnly, writeColumns, create, archive, approve }`, where
  `approve` lists the approval columns in `writeColumns` the viewer may decide
  (approve or reject). It never returns the view filter or access, approvers,
  or agent instructions and inputs.
- `query` `filter` and `sort` narrow the view; they are ANDed with the view
  filter and may reference only projected columns. `limit` is 1-500
  (default 100). Pass `nextCursor` back as `cursor` for the next page.
  `search` (1-200 chars) is the Bases free-text search over the projected
  searchable columns, ANDed with everything else. The input has no
  `asUserId`: Pages never read a view as someone else.
- `views.version` returns `{ fingerprint }` (32 hex) over the rows the viewer
  sees through the view plus the view and schema versions. Pages poll it and
  refetch only when it changes; it carries no row data. It needs view read
  (an aggregate-only or write-only viewer gets `403 base_forbidden`). The
  page kit runtime reads it every 5 s per view while the page is visible,
  inside the page's 60-call budget (it skips a tick at 45 calls in the last
  minute), and falls back to re-reading rows every 30 s when the release
  does not declare it or the read is refused (`console/widgets` Runtime).
- `charts.data` returns the chart's aggregated groups for viewers the
  chart's view admits (aggregate mode is enough). The page kit pairs it with
  each `<ravi-chart>`'s `chartId` in `kit.actions`; the runtime re-reads it
  every 60 s while the page is visible.
- `rows.get` needs a row read grant on the view. A row outside the view
  filter, an archived row, and a row that does not exist are the same
  `404 not_found`.
- `rows.create` and `rows.update` accept only the viewer's `writeColumns`.
  `update` changes only the keys present and requires the `version` the viewer
  read. `idempotencyKey` (8-128 of letters, digits, `.`, `_`, `:`, `-`) is
  unique per logical write; a retry with the same key and input replays the
  first result, a different input is `409 idempotency_conflict`.
  Values follow the Bases type table, including its conversions for every
  surface (a single string, or a single `{ type, id }` for `ref`, is a
  one-item array; numeric strings for `number`; `"true"`/`"false"` for
  `checkbox`). Null clears, and `""` clears `multi_select` and `person`.
  Agent columns are never writable (`validation_failed`, `agent_readonly`).
  An approval value is `"pending"`, `{ state, note? }`, or null; deciding
  (`approved`, `rejected`) by a viewer who is not an approver is
  `403 approval_forbidden`, and who decided and when come from the session.
- `rows.archive` needs a write principal on the view AND the view's `archive`
  grant (`capabilities.archive`); otherwise `403 base_forbidden`. The row must
  be inside the view filter and not archived (else `404 not_found`, never a
  conflict) and at `expectedVersion` (else `409 version_conflict`). The Bases
  archive service takes no idempotency key: a retry after a successful archive
  is `404 not_found` because the row left the view, and Pages treat it as
  done. Restoring is a direct row operation (Console API or CLI), not a
  Pages action.
- `lastWriteWins` is not exposed to Pages: writes always carry
  `expectedVersion`.

They differ from the project-list actions in three ways:

- they are excluded from the curated implicit allowlist, so a release MUST
  declare them in `uses`. Each ship declares only the ids its own Page calls;
  the host allowlist is the union over the active routes (see Page Manifesto
  Allowlist), and an id stays allowlisted for every Page on that host while
  any active route declares it;
- the connector layer requires project `read` for every class, including
  writes, because the view's `access` decides who may write; a viewer without
  a `page_viewer` grant on the view is refused by the Bases service (a view
  that does not admit the viewer at all is `404 not_found`; an admitted viewer
  missing the needed grant is `403 base_forbidden`);
- they require a `human_viewer` claim-code session (capture and unscoped
  Pages sessions get `connector_permission_required`; a password-only viewer
  has no Pages session and the Worker answers
  `401 connector_session_required`), and writes
  (`rows.create`, `rows.update`, `rows.archive`) require an exact `Origin`
  match (`connector_unauthorized` otherwise).

#### Bases error bodies

Every exec error body is `{ "error": "<code>" }`. `ravi.bases.*` errors are the
one exception to coarse bodies, so generated forms can show field messages
and resolve conflicts. Two codes add exactly one field:

```json
{ "error": "validation_failed", "fieldErrors": { "email": "Enter a valid email address." } }
```

```json
{
  "error": "version_conflict",
  "current": { "rowId": "0c7a…", "version": 4, "values": { "status": "opt_won" } }
}
```

- `fieldErrors` (`400 validation_failed`, from `rows.create` and
  `rows.update`) is keyed by the submitted value key, a writable column the
  Page left empty that is `required`, or `body`, `values`, `expectedVersion`,
  `idempotencyKey`. The Bases service restricts these keys to what the Page
  submitted and the view's writable columns; a non-projected key and an
  unknown key get the same message. A broken `write.set` preset (for example
  a person who left the organization) is `409 view_invalid`, never a field
  error on the preset key.
- `current` (`409 version_conflict`, from `rows.update` and `rows.archive`)
  is the current row projected through the view, shaped like `Row` (no
  `users`). For a viewer without row read on the view it is
  `{ rowId, version, values: {} }`.
- The host re-validates these details (`fieldErrors` as a string map,
  `current` as `Row`) and drops everything else from the service error
  (`reason`, other fields). Any other code, or a detail that does not match
  its code or shape, is `{ error }` only. Audits record the code only.
- Non-Bases actions always return `{ error }`. The Pages Worker passes the
  exec response body through unchanged.

Other Bases codes a Page may receive: `not_found` (404), `base_forbidden`
(403), `approval_forbidden` (403), `unknown_property`, `invalid_filter`,
`cursor_invalid` (400, query
input), `view_invalid` (409, the view needs a manager), `write_escapes_view`
(409, the change would move the row out of the view), `idempotency_conflict`,
`base_archived`, `limit_exceeded` (409), and `query_timeout` (503).

### `ravi.salas.*`: private profiles, requests and project rooms

Eight platform actions (versioned, `providerId: ravi`), owned by the module
`salas`; `console/salas` is their contract (inputs, outputs, limits, codes,
idempotency) and says what they do not do.

| Id | Class | `requiredScopes` | Backed by |
| --- | --- | --- | --- |
| `ravi.salas.agents.list` | read | `["console.salas.read"]` | `listAgentProfiles` |
| `ravi.salas.agents.create` | write | `["console.salas.write"]` | `createAgentProfile` |
| `ravi.salas.agents.update` | write | `["console.salas.write"]` | `updateAgentProfile` |
| `ravi.salas.rooms.request` | write | `["console.salas.write"]` | `requestRoom` |
| `ravi.salas.rooms.requests.get` | read | `["console.salas.read"]` | `getRoomRequest` |
| `ravi.salas.rooms.enter` | write | `["console.salas.write"]` | `enter` |
| `ravi.salas.rooms.conduct` | write | `["console.salas.write"]` | `conduct` |
| `ravi.salas.rooms.end` | write | `["console.salas.write"]` | `end` |

The last three writes require an injected host and the direct session of
a member. The link alone gives no access. The organization entitlement and
current project read permit joining an active room. Opening and managing
it still require the requester and the Salas role action. The catalog knows
the viewer and host availability, while exec also checks the requested room.
For each connection, pass the ephemeral `admissionId` from its own `enter`
response to the trusted media host alongside `requestId` and `runId`.
The host authenticates the same session independently. Only the host consumes
the reservation. Keep this identifier out of shared links and management calls.
See Project room participation in console/salas.


- Opt-in like `ravi.bases.*`: outside the curated allowlist and the
  always-allowlisted set, so a release runs them only when its `uses` names
  them.
- Admission beyond the common exec checks is the one of `ravi.bases.*`, with
  its own feature: a `human_viewer` session of this site, for a write an
  `Origin` that is exactly the request host (401 `connector_unauthorized`
  otherwise), and `console.salas` on for the organization and the member's
  role (403 `connector_permission_required` otherwise), except for the
  project member admission described above.
- The host builds the caller from the site (organization, project) and the
  session (person). No input names any of them.
- The catalog GET marks them `executable` only when exec would run them for
  this viewer with a direct member session. Project entry has its own
  entitlement check. Live actions require a private-only origin and host.
  Ownership and active execution are checked with the input at exec time.
- Errors are `{ error }` only.
- No agent runs them: the operation registry (text Page chat, MCP server) does
  not list them, and the voice Page chat leaves them out of the actions it
  offers its agent (`pages/chat/session.ts`), also when the page declares them.

### Site built-in: `ravi.knowledge.search`

`ravi.knowledge.search` (revision 1, `auth: platform`, `providerId: ravi`,
`class: read`, no required scopes or roles, backed by
`searchMarkedPagesForViewer`) returns excerpts of this site's own routes that
the organization marked for page viewers (`console/knowledge/marks`). Page Chat
calls it through `bases_call`; it is the only data action a guest has.

- Input: `{ query: string 1-500, limit?: 1-5 }` (default 4). Output:
  `{ results: [{ path, url, anchor, heading, text }], issues: string[] }`.
- It is excluded from the curated implicit allowlist, so it is never listed
  for page JS by default.
- Exec treats it as a **site built-in**, handled right after the Pages session
  check and before the member-only checks: it skips the `uses` allowlist and
  revision check, because it returns only text of routes on the same site that
  are marked `page_viewers` and that the viewer can already open.
- It requires Page Chat on for the site (`console.pages.chat` available to the
  organization plus the site setting); otherwise 403
  `page_chat_disabled_for_site`.
- Viewer: the member workspace when the member check passes, else a guest
  (`resolvePagesGuestViewer`, `console/pages/private-auth`); neither is 401
  `connector_unauthorized`. Every other action keeps the member path: a guest
  calling `ravi.bases.*` or any other id still gets 401 `connector_unauthorized`.
- Rate limit: 30 calls per minute per viewer and site
  (`pages-knowledge:<siteId>:<userId>`), then 429 `connector_rate_limited`.
- Search: the site's active `page_viewers` marks (read from `page_routes`);
  a guest keeps only routes `canUserViewPagesRoute` allows, a member needs
  project read. The scope is the site's project, no org-level chunks, and only
  the documents the marks pinned, so text added in a newer, unapproved version
  is never returned. Candidates are reloaded under the same scope; each excerpt
  is neutralized and at most 1200 characters, and all excerpts together stay
  under 5600 characters (the shell clips tool results at 6000).
- No visible marked route answers `{ results: [], issues: ["no_marked_pages"] }`
  without a run. A query with no searchable terms answers
  `issues: ["no_searchable_terms"]`.
- Each search writes one Knowledge run (`audience: page_viewer`,
  `surface: page_chat`, actor the viewer) with ids, counts and citations
  without text. The visitor's words are not stored: `query_text`,
  `normalized_query` and `query_hash` are null. It records one usage event
  `knowledge.page_chat_searches` keyed by the run id.
- The exec audit row carries the outcome and `audience: member|guest`, never
  the query.

## Example: Page That Lists My Pages

### Agent prompt (publish time)

```text
Build a private Ravi Page that lists the viewer's Pages sites in this
project.

Use only the Pages connector dialect:
- Discover tools from the catalog slice.
- Manifesto uses: ["ravi.pages.sites.list"]
- At view time call POST /_ravi/connectors/exec with that id.
- Do not call console.ravi.bot or link.ravi.so from Page JS.
- Do not ask the viewer to "Connect Ravi".
- Identity is the Pages session. If exec returns connector_session_required,
  send the viewer through private Pages auth and retry.
```

### Manifesto

```json
{
  "entrypoint": "index.html",
  "basePath": "/",
  "uses": ["ravi.pages.sites.list"]
}
```

### View-time call

```js
const res = await fetch("/_ravi/connectors/exec", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "ravi.pages.sites.list", input: {} }),
});
const body = await res.json();
if (!body.ok) {
  // connector_session_required => start private auth
  throw body;
}
const sites = body.output.items;
```

The generated JS MUST treat `output` as already projected. It MUST NOT
expect CLI envelope fields (`requestId`, raw `PageSite` rows, comment
unread counts).

## Gaps And Conflicts

Existing drafts do not yet describe platform actions or a Pages host
bridge. Until implementation, these restrictive interpretations win:

1. `console/connectors` says every connector is oauth + vault +
   person-owned `provider_connections`. **Platform actions are not
   connectors in that vault sense.** They share the catalog id dialect and
   safety classes only. Token-custody rules still apply to oauth.
2. `console/connectors/catalog` currently implies oauth preflight
   (connection, provider scopes) for every exec. **Platform exec skips
   steps 3–6 of that preflight** (connection/provider/scope/resource) and
   substitutes Pages session + membership + project-of-site. Schema and
   "action exists / implemented" checks still apply.
3. `console/action-registry` ids (`console.pages.sites.list`) are not Pages
   dialect ids. Mapping is one-way: catalog → helper. Do not expose the
   registry as the in-page tool list.
4. `console/provider-registry` has no `ravi` provider. **Do not add `ravi`
   as an OAuth/watch provider.** `providerId: ravi` is catalog-only.
5. Package manifests in `console/pages/publish` do not yet include `uses`.
   This spec adds that field. Publish MUST reject unknown keys only after
   `uses` is implemented; until then treat `uses` as specified here.
6. Reserved `/_ravi/*` lists in `console/pages` do not yet name
   `/_ravi/connectors/*`. This spec adds those routes. User routes still
   cannot claim them.
7. A public Page with `uses` still cannot exec platform/oauth actions
   without a viewer session. Public edge-manifest serving MUST NOT be
   mistaken for connector authorization.
8. Cross-project navigation is `ravi.projects.list` plus an explicit
   viewer-chosen `projectRef` on `ravi.pages.sites.list` (or
   `ravi.pages.published.list`). The default of those list actions stays
   the current site's project.

## Security

- Viewer identity only. Publisher tokens never ride the host bridge.
- Page JS is untrusted. Allowlist + snapshot schema + server auth are the
  boundary.
- Host-only Pages cookies stay host-only (`console/pages/private-auth`).
- Audit exec and denial with site, release, action id, revision, viewer
  user id, and outcome. No tokens, no raw email bodies, no provider
  payloads.
- Rate-limit per viewer, site, and organization, keyed on the verified
  session and site, never on the request IP (every exec comes from the Worker).
- Destructive actions keep step-up (`console/connectors`).

## Acceptance Criteria

- One catalog describes platform and oauth actions with the required
  fields above.
- Page manifesto `uses: string[]` is the publish-time allowlist; exec
  rejects ids outside the release snapshot.
- Host bridge is same-origin `GET /_ravi/connectors/catalog` and
  `POST /_ravi/connectors/exec`.
- Platform dispatch uses Pages session + membership + existing helpers
  (`listProjects`, `listPageSitesForProject`). Default site/published
  lists bind the current site's project; explicit `projectRef` is
  viewer-authorized in the same org.
- Oauth dispatch uses the viewer's own vault connection, never the
  publisher's and never one selected by project.
- No "Connect Ravi" OAuth flow exists.
- Full Console API / action-registry dump is not the Pages catalog.
- Agents are instructed to slice the catalog and never embed CLI URLs in
  Page JS.
- `ravi.projects.list` and `ravi.pages.sites.list` have locked ids,
  schemas, and backing paths. Optional `projectRef` stays revision 1.

## Residual Implementation

Host catalog + exec for platform reads is shipped. Still not in this
change:

1. A dedicated `page_site_releases` snapshot column (today: artifact /
   publish metadata).
2. Oauth view-time dispatch into `link.ravi.so` using the viewer's own
   connection. The approved connections model (2026-10-10) adds, for when it
   ships: viewer consent per site and per action, private organization routes
   only, and an admin switch for Pages connectors. That needs its own
   revision of this spec and of `console/connectors/personal-connections`.
3. The hub HTML Page itself (republish separately).
