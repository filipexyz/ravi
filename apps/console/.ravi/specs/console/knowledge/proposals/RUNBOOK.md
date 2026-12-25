---
id: console/knowledge/proposals
title: "Knowledge Proposals Runbook"
kind: feature
domain: console
capability: knowledge
feature: proposals
owners:
  - ravi-console
status: draft
---

# Knowledge Proposals Runbook

## Run the DB tests

```bash
DB=kn_f2_$$
createdb -h 127.0.0.1 -p 55432 -U postgres "$DB"
U=postgres://postgres@127.0.0.1:55432/$DB
DATABASE_URL=$U bunx drizzle-kit push --force --strict=false
KNOWLEDGE_TEST_DATABASE_URL=$U DATABASE_URL=$U bun test src/server/console/knowledge/f2.db.test.ts
dropdb -h 127.0.0.1 -p 55432 -U postgres "$DB"
```

## Publish fails on the card

| Error | Fix |
|---|---|
| `faq_site_unavailable` | The project has no default Pages site; publish any page first. |
| `faq_site_not_public` | `ravi pages visibility <site> public --execute`, then publish again. |
| `faq_route_taken` | The project serves its own `/faq`; answer there or move that page. |
| `faq_busy` | Another publish held the lock for 30 s; retry. |
| `knowledge_route_not_captured` | The page storage keeps no bytes (metadata driver) or capture failed; check R2 env. |

## Find a proposal

```sql
select id, kind, status, project_id, local_installation_id, waiting_count, expires_at, result_json
from knowledge_proposals where organization_id = '<org>' order by created_at desc limit 20;
```

Pending proposals past `expires_at` are expired by the Console tick.
