---
id: console/knowledge/sources
title: "Knowledge Sources: Why"
kind: feature
domain: console
capability: knowledge
feature: sources
owners:
  - ravi-console
status: draft
---

# Why sources work this way

- **One origin key per captured thing.** Meetings and pages are captured again
  and again (webhook, repair, every publish). Keying the source by what it is
  makes every capture land on the same source, version it, and lock it, so two
  captures never race into two sources.
- **Trust tiers.** What a person approved, what was published, and what was
  said in a call are not equally reliable; ranking needs to know which is
  which. `/faq` is approved only for the exact bytes the Console wrote, because
  any Pages writer can publish that route.
- **Revoke against the active set.** A release's predecessor is fixed when it
  is created, so diffing with it would be wrong after a rollback; the active
  set is what the site serves now.
- **Only the active release is read.** A job that runs after another release
  went live would otherwise store text the site no longer serves.
- **Site move deletes, not transfers.** Knowledge, citations and marks belong
  to the organization that captured them. Carrying them over would leak the old
  organization's audit and approvals; deleting and recapturing is simple and
  correct.
- **Retention in the Console tick.** Vercel cron is the one scheduler the
  Console has; each step is bounded so a tick fits its function limit.
