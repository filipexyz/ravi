---
id: console/next-app
title: "Console Next App"
kind: capability
domain: console
capability: next-app
tags:
  - nextjs
  - frontend
owners:
  - ravi-console
status: draft
normative: true
---

# Console Next App

## Framework

Ravi Console SHOULD be built as a Next.js App Router application.

The app SHOULD use:

- TypeScript;
- React Server Components where practical;
- server actions or route handlers for mutations;
- WorkOS AuthKit integration;
- TanStack Query for server state;
- TanStack Table for operational tables;
- TanStack Form for complex forms;
- TanStack Virtual for long logs, timelines, and large lists;
- server-side authorization helpers;
- a component system that supports dense operational UI.

## Package Management

Use bun for all package management.

Do not manually edit dependency versions in `package.json` when adding or removing packages.

## Routing

The app SHOULD reserve route groups for:

```text
(marketing)       optional public pages
(auth)            auth callback and provider flows
(console)         authenticated screens that belong to no organization (/bugs, /connectors, /org picker)
(org)/[org]       every organization screen, under /<org>
api/              server routes and webhooks
```

### Organization URLs

Every organization screen MUST carry its organization in the URL, so a link
opens the same organization for anyone who follows it, whatever they last
picked in another tab:

```text
/<org>                         the organization's projects
/<org>/projects/new            new project
/<org>/<section>/...           organization screens (members, settings, library, domains, billing...)
/<org>/p/<project>/...         a project's screens
```

- `<org>` is the organization slug, or its id when the slug equals a first
  segment the Console serves itself (`CONSOLE_TOP_LEVEL_SEGMENTS` in
  `src/lib/console-paths.ts`). Both resolve, except that a reserved segment
  never renders a screen under the slug: an organization that was slugged that
  way before the segment was reserved (a saved `/credential/projects/new`) is
  resolved among the reader's own organizations and the link moves to its id
  URL (or, when the organization was renamed away from that slug since, to its current URL by the rename history), keeping the rest of the path, the query and the fragment, before the
  screen or its form appears. If no single organization of the reader's has
  that slug, the picker is shown. Nothing is saved from a screen whose URL
  names one organization while the request names another.
- The org in a URL only picks among the reader's organizations: the server
  resolves it with an active membership like any other organization reference
  and never grants access by it. A reader who isn't a member sees the picker,
  never another organization's data.
- Code writes app paths (`/projects`, `/org/<section>`, `/p/<project>/...`)
  and turns them into URLs with `orgPath` (server) or `useOrgHref` /
  `useOrgRouter` (browser). The link primitives (`Button`, `MenuItem`,
  `ListRow`, `TabNav`, `DataTable`, `@/ui/link`) apply it themselves.
- Browser requests to the Console API send the page's organization in the
  `x-ravi-org` header (`?org=` where a header can't be set). Without it the API
  uses the `ravi_console_org` cookie, which remembers the last organization
  opened.
- The app paths themselves keep answering with a redirect: `/p/<project>/...`
  to the organization that owns the project when the reader is a member of it,
  anything else to the organization of the Console page the link was followed
  from, then the remembered one, then the picker. Links already sent (emails,
  chats, the Pages Worker, older CLIs) keep working.
- Links the server builds for people (notifications, CLI review links) MUST
  use the organization URL.

## UI Direction

The Console is an operational SaaS UI.

It SHOULD be:

- dense but readable;
- fast for repeated workflows;
- clear about current organization/project/site when scoped;
- restrained in visual style;
- optimized for tables, timelines, logs, settings, and publish status.

It SHOULD NOT use marketing-style hero layouts for the authenticated app.

## Provider Boundary

WorkOS imports SHOULD be isolated to auth boundary modules, route handlers, middleware, and provider adapters.

Domain services SHOULD receive internal user, organization, membership, and permission data.

TanStack usage SHOULD follow `console/tanstack`.

## Acceptance Criteria

- The app can render an authenticated console shell.
- Auth provider details are not scattered through feature components.
- Routes can enforce organization and project access server-side.
- Stateful data UI uses TanStack primitives by default.
- The design supports projects, artifacts, Pages, logs, billing, and settings without a structural rewrite.
