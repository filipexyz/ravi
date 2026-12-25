---
id: console/knowledge/sources
title: "Knowledge Sources Checks"
kind: feature
domain: console
capability: knowledge
feature: sources
owners:
  - ravi-console
status: draft
---

# Knowledge Sources Checks

- `routeConfigJsonForInput` drops a `knowledge` key from caller input (`publish.test.ts`).
- `publish.test.ts` passes a no-op `knowledgeHook`, and the hook runs on the repaired manifest path.
- A `spa` route is captured; a `prefix` route is skipped; an `spa` route that
  shares its path with an `exact` one is skipped.
- Activating an older release again enqueues its captures again (the key
  carries the activation instant).
- Page chunks use `h:` heading-path keys, heading `id` anchors, the `:~:text=` fallback and `baseViews`.
- A new release without a path revokes `page:<siteId>:<path>`; activating an older release revokes the paths only the newer one had; the route's mark is suspended `route_removed`.
- A new version suspends a web mark (`new_version`); `/faq` bytes with another hash are `published` and suspend the faq mark; the matching hash is `approved`.
- Moving a site deletes its `page:<siteId>:*` content in the old organization, leaves those sources `revoked` and removes its marks, leaving other sites alone; a same-organization move revives the source under the new project on the next capture; making the site its project's default changes nothing (`src/server/admin/pages.db.test.ts`).
- Retention nulls `query_text` and `normalized_query` after 30 days, deletes content past `retain_until`, expires pending proposals, and keeps archived documents a mark pins.
- Tick GET is 401 without the cron bearer, 503 when `CRON_SECRET` is unset even with the admin token set; POST takes only the admin token.
- Tests: `bun test src/server/console/knowledge/tick.test.ts src/server/console/knowledge/retention.test.ts src/server/console/knowledge/job-handlers.test.ts src/server/console/knowledge/producers/ src/server/console/pages/publish.test.ts`; DB: `src/server/console/knowledge/capture.db.test.ts src/server/admin/pages.db.test.ts`.
