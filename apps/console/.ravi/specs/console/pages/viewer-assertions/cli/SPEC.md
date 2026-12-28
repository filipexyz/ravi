---
id: console/pages/viewer-assertions/cli
title: "Pages Viewer Assertion Audiences CLI"
kind: feature
domain: console
capability: pages
feature: viewer-assertions-cli
tags:
  - ravi-pages
  - cli
  - identity
owners:
  - ravi-console
status: draft
normative: true
---

# Pages Viewer Assertion Audiences CLI

## Intent

Expose the existing site-scoped viewer-assertion audience registry to the Ravi CLI. This spec is the Console HTTP contract. The OSS `ravi` command is a thin client of these routes and is not implemented here.

List, set, and remove reuse the console audience registry. They do not mint viewer assertions, publish JWKS, or add an auth stack. App-gateway verification of assertions is out of scope.

## OSS Commands

```text
ravi pages assertion audiences list --site <host> --json
ravi pages assertion audiences set --site <host> --aud <aud> --origin https://… [--origin …] --execute
ravi pages assertion audiences remove --site <host> --aud <aud> --execute
```

`--site` is a Pages host or the site ref other Pages CLI commands already accept. `--aud` is the exact audience string. Each `--origin` is one allowed `https` origin. `set` and `remove` require `--execute`. `list` is read-only.

The local command resolves the current Console project, then calls the routes below. `--site <host>` is sent as `:siteRef`.

## HTTP

Authentication is the existing CLI session (`Authorization: Bearer` via `authenticateCliRequest`), the same path as other `/api/cli/*` routes.

```text
GET    /api/cli/projects/:projectRef/pages/:siteRef/viewer-assertion-audiences
PUT    /api/cli/projects/:projectRef/pages/:siteRef/viewer-assertion-audiences
DELETE /api/cli/projects/:projectRef/pages/:siteRef/viewer-assertion-audiences
```

`:projectRef` is a project id or slug.

`:siteRef` resolves in order:

1. Site id or slug in that project, same as other Pages CLI routes such as domain bind.
2. When that misses and the value is a hostname, the site default hostname. A `*.ravi.page` host also matches the site slug.
3. When that misses, an active Pages custom hostname bound to a site in that project.

The site must be `active`. A missing or inaccessible project or site returns CLI `PROJECT_ACCESS_DENIED` (403), matching other Pages CLI routes.

Responses set `cache-control: no-store`.

### Authorization

| Operation | CLI scope | Project access |
| --- | --- | --- |
| list | `console.projects.read` | project read |
| set | `console.projects.link` | project write |
| remove | `console.projects.link` | project write |

### List

`GET` returns the site's registered audiences:

```json
{
  "items": [
    {
      "audience": "https://api.customer.example",
      "id": "…",
      "organizationId": "…",
      "origins": ["https://demo.ravi.page"],
      "projectId": "…",
      "siteId": "…",
      "status": "active",
      "updatedAt": "2026-09-29T00:00:00.000Z"
    }
  ],
  "projectRef": "demo-project",
  "siteRef": "demo.ravi.page"
}
```

`status` is `active` or `disabled`.

### Set

`PUT` upserts one audience. The body matches the console registry, and `aud` is an alias of `audience`:

```json
{
  "audience": "https://api.customer.example",
  "origins": ["https://demo.ravi.page"]
}
```

Repeating an audience on the same site replaces its origins. Validation is the console registry validation:

- the audience is an exact string with no spaces or `*`;
- `origins` has one to eight entries;
- each origin is an `https` origin with no path, query, port, userinfo, or `*`;
- each origin hostname is that site's default hostname or an active custom hostname.

`200` returns the saved audience fields plus `projectRef` and `siteRef`.

### Remove

`DELETE` removes by the exact audience string, not by registry id. Supply either:

- query `aud` or `audience`, or
- a JSON body `{ "audience": "…" }` or `{ "aud": "…" }`.

When both are present they must be the same string. An unknown audience on a resolved site is HTTP `404` with CLI code `PAYLOAD_INVALID` and does not delete a different row.

`200` returns:

```json
{
  "audience": "https://api.customer.example",
  "id": "…",
  "projectRef": "demo-project",
  "siteRef": "demo.ravi.page"
}
```

## Audit

Set writes `pages.viewer_assertion_audience.upserted`. Remove writes `pages.viewer_assertion_audience.deleted`. Metadata may include the audience, origins, site id, and request id. It must not include assertion JWTs or signing keys.

## Errors

CLI errors use `{ error: { code, message, requestId } }`.

| Condition | HTTP | CLI code |
| --- | --- | --- |
| Missing CLI session | 401 | `AUTH_REQUIRED` |
| Missing read scope on list, or missing write scope on set/remove | 403 | `PROJECT_ACCESS_DENIED` |
| Project or site is missing or not accessible | 403 | `PROJECT_ACCESS_DENIED` |
| Malformed audience or origin, including a wildcard, a non-https origin, or a hostname that is not this site | 400 | `PAYLOAD_INVALID` |
| Audience is not registered on this site | 404 | `PAYLOAD_INVALID` |

## Non-Goals

- Implementing the OSS `ravi` binary
- Minting viewer assertions from the CLI
- App-gateway changes
- A separate auth, session, or origin-validation stack
