---
id: console/knowledge/marks
title: "Knowledge Route Marks Checks"
kind: feature
domain: console
capability: knowledge
feature: marks
owners:
  - ravi-console
status: draft
---

# Knowledge Route Marks Checks

- `src/server/console/knowledge/marks.db.test.ts`: pinning, re-approval,
  suspension, unmark, audit rows and the injected inbox call; a mark with an
  `expectedDocumentId` that is no longer current is 409 `knowledge_mark_stale`
  and writes nothing; a mark pins `approvedHtmlSha256` from the document.
- `src/server/console/knowledge/capture.db.test.ts`: a release whose marked
  route serves other bytes suspends the mark before any capture, and the same
  bytes leave it active; unreadable bytes at a marked route suspend it.
- `src/server/console/knowledge/f2.db.test.ts`:
  - the card POST refuses an untrusted origin (403) and an impersonated session;
    a non-admin gets `?error=knowledge_mark_forbidden`;
  - a contacts audience naming another org's installation, or an instance not
    in `knowledgeInstances`, is 400 and writes nothing;
  - a card post without `expectedDocumentId`, or with a version that is no
    longer current, answers `?error=knowledge_mark_stale` and writes nothing;
  - a mark through the card answers 303 `?done=mark` and writes a
    `knowledge.marks.changed` item with `{routeId, action}` and no text;
  - the route card shows the same not-found view to another org and to a member
    without project read;
  - the mirror returns only active marks for the caller's installation and sent
    instances, and drops a page whose source was revoked;
  - the marks listing filters by URL and links the card.
- `src/server/console/knowledge/proposals.test.ts`: section diff by `stable_key`.

Run: see `../proposals/RUNBOOK.md` for the throwaway database command.
