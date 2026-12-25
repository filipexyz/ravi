---
id: console/knowledge/marks
title: "Knowledge Route Marks"
kind: feature
domain: console
capability: knowledge
feature: marks
tags:
  - knowledge
  - pages
  - governance
owners:
  - ravi-console
status: draft
normative: true
---

# Knowledge Route Marks

## Intent

A route mark says who outside the project may hear one Ravi Page route, and
which version of its text they hear. Without an active mark, a page's text
reaches nobody outside the project (no Page Chat guests, no contacts).

## Storage

- A mark lives in `page_routes.route_config_json.knowledge` (`KnowledgeRouteMarkV1`:
  `state`, `audiences`, `approvedDocumentId`, `approvedVersion`,
  `approvedContentHash`, `approvedHtmlSha256`, `approvedBy`, `approvedAt`,
  `managedBy`, `faqHtmlSha256`, `suspendedAt`, `suspendedReason`).
  `approvedHtmlSha256` is the sha256 of the entry HTML the pinned document was
  captured from (its `source_location_json.htmlSha256`): a mark approves bytes,
  not only extracted text.
- The release copy (`page_release_routes.route_config_json`) MUST NOT carry the
  key. Publish strips it from caller input (`stripReservedRouteConfig`).
- Every reader looks the mark up by `route_id` in `page_routes`
  (`readActiveRouteMark`). Only `src/server/console/knowledge/marks.ts` reads or
  writes the key.

## Audiences

- `page_viewers`: org members with project read and guests with a grant who can
  already open the route.
- `contacts:<localInstallationId>:<instanceId>`: the contacts one installation
  serves through one OSS instance (`instances.name`). The card accepts it only
  when the installation belongs to the route's organization, is not revoked and
  reported the instance in `local_installations.metadata_json.knowledgeInstances`;
  anything else is 400 "Unknown contacts audience."

## Writing

- `mark` and `reapprove` pin the route's current active knowledge document
  (source `page:<siteId>:<path>`) under `pg_advisory_xact_lock('knowledge_mark:'||routeId)`.
  No captured document is 409 `knowledge_route_not_captured`.
- `expectedDocumentId` names the version the approver reviewed (the card's
  hidden field, or the document `/faq` just captured). When the current
  document is another one, the write is 409 `knowledge_mark_stale` and nothing
  changes, so a mark never pins text nobody saw. The card always sends it for
  `mark` and `reapprove`; a post without it is `?error=knowledge_mark_stale`.
- `unmark` removes the key.
- A new captured version suspends a `web` mark (`suspendedReason: "new_version"`);
  the capture reads the mark again after its ingest, so a mark written meanwhile
  is not missed. Leaving the active release suspends it (`route_removed`). A
  suspended mark reaches nobody until re-approved.
- Suspension does not depend on the capture. When a release becomes active,
  every captured route with an active mark whose served entry HTML hashes to
  neither `approvedHtmlSha256` nor (for `faq`) `faqHtmlSha256`, or cannot be
  read, is suspended `new_version` at once, before any capture job runs. A
  capture that finds no bytes for a route with an active mark suspends it too.
- `managedBy: "faq"` is written only by the `/faq` writer with the sha256 of the
  HTML the Console rendered. The card refuses `mark`/`reapprove` on it
  (`faq_managed`); it may be unmarked.
- Every change writes an audit row `knowledge.route_mark.*` (ids only) and an
  inbox item `knowledge.marks.changed` targeted at the organization, with
  payload `{routeId, action}` and no text.

## One-card page

`GET /k/routes/[routeId]` loads the route first and builds the workspace for its
organization (not the selected one). It requires project read, otherwise it
shows the same not-found view as a missing id. It shows the page URL, the state
(Not marked / Marked / Needs re-approval), the current sections, the section
diff against the approved version by `stable_key` when suspended, and one
checkbox per reported instance plus `Page viewers`.

`POST /api/console/knowledge/cards/routes` (form `routeId`, `action`,
`audiences[]`, `expectedDocumentId` = the current document the card showed) requires a trusted same-origin post, refuses impersonated
sessions, requires project admin and answers 303 `/k/routes/<routeId>?done=<action>`
or `?error=<code>`.

## CLI listing

`GET /api/cli/knowledge/marks?url=` lists marks of routes in projects the caller
can read; with `url`, only that page's marks and `card.url` when the URL is a
route of the active release of a site in scope.
