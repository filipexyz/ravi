---
id: console/pages/connectors
mode: runbook
---

# Pages Connectors Host Bridge

## Smoke (private site)

1. Publish a private Page whose manifesto includes
   `uses: ["ravi.projects.list", "ravi.pages.sites.list"]` (or rely on the
   curated platform fallback for a legacy release with no snapshot).
2. Open the site in a browser and complete Pages private auth so
   `__Host-ravi_page_session` is set on the site host.
3. From the page origin (DevTools or a same-origin snippet):

```js
const catalog = await fetch("/_ravi/connectors/catalog", { credentials: "include" });
const catalogBody = await catalog.json();
console.log(catalog.status, catalogBody.actions.map((a) => a.id));

const projects = await fetch("/_ravi/connectors/exec", {
  method: "POST",
  credentials: "include",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "ravi.projects.list", input: {} }),
});
const projectsBody = await projects.json();
console.log(projects.status, projectsBody);

const current = await fetch("/_ravi/connectors/exec", {
  method: "POST",
  credentials: "include",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "ravi.pages.sites.list", input: {} }),
});
console.log(current.status, await current.json());

const otherRef = projectsBody.output.items.find((p) => p.id !== catalogBody.projectId)?.slug;
if (otherRef) {
  const other = await fetch("/_ravi/connectors/exec", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "ravi.pages.sites.list", input: { projectRef: otherRef } }),
  });
  console.log(other.status, await other.json());
}
```

4. Expect `Cache-Control: private, no-store`, catalog actions including
   both `ravi.projects.list` and `ravi.pages.sites.list` with
   `auth: "platform"`, exec `{ ok: true, output: { items: [...] } }` for
   viewer-accessible projects, default `sites.list` scoped to **this
   site's project**, and `sites.list` with `projectRef` scoped to that
   project only when the viewer can access it.
5. A request without the session cookie must fail exec with
   `connector_session_required`. A password-visitor cookie is not enough.
   A `projectRef` the viewer cannot read must fail with
   `connector_permission_required`.

`curl` against the site host works if it forwards the Pages session
cookie and a matching `Origin`.

## Residual gaps

- Snapshot is not a `page_site_releases` column yet. It is stored on
  artifact version / publish metadata and enforced at exec when present.
- Oauth view-time dispatch into `link.ravi.so` is not in this spike.
- Catalog GET does not yet start private-auth for browser navigations;
  XHR/fetch callers receive JSON and the Page should send the viewer to
  auth start.

## `ravi.knowledge.search` database test

Run against a throwaway database with the current schema (never a shared one):

```bash
createdb -h 127.0.0.1 -p 55432 -U postgres kn_pages_search
U=postgres://postgres@127.0.0.1:55432/kn_pages_search
DATABASE_URL=$U bunx drizzle-kit push --force --strict=false
KNOWLEDGE_TEST_DATABASE_URL=$U DATABASE_URL=$U bun test src/server/console/pages/connectors/knowledge-search.db.test.ts
dropdb -h 127.0.0.1 -p 55432 -U postgres kn_pages_search
```

A guest who reports "Page Chat cannot answer about this page": check that the
route has an active `page_viewers` mark (`/k/routes/<routeId>`), that the mark
was not suspended by a newer version, and that the guest's grant covers the
route or the site.

