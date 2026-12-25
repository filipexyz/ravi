---
id: console/knowledge/marks
title: "Knowledge Route Marks Runbook"
kind: feature
domain: console
capability: knowledge
feature: marks
owners:
  - ravi-console
status: draft
---

# Knowledge Route Marks Runbook

## See a route's mark

```sql
select id, path, route_config_json->'knowledge' as mark
from page_routes where id = '<routeId>';
```

## A contact hears an old version

The mark is pinned. Open `/k/routes/<routeId>`: when it says "Needs
re-approval", the page changed; re-approve to pin the current version.

## Stop a page from reaching contacts at once

Unmark it on `/k/routes/<routeId>`. The daemon re-syncs its mirror on the
`knowledge.marks.changed` item (debounced to one per minute) and drops the
mirror after 24 h without a sync anyway.

## "Unknown contacts audience."

The installation has not reported that instance. Run the daemon's mirror sync
(it sends `instances`), or check `local_installations.metadata_json->'knowledgeInstances'`.
