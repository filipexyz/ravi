---
id: console/bug-reports/why
title: "Why Console Bug Reports"
kind: why
domain: console
capability: bug-reports
owners:
  - ravi-console
status: draft
normative: false
---

# Why Console Bug Reports

Org feedback is a lightweight product-signal stream on the audit ledger. It is scoped to an organization, has no status lifecycle, and is the wrong place to track whether a defect is being fixed.

Operators and local CLI users need a durable report they can reopen later. That requires a first-class row, a reporter identity, and a status field. Putting those rows on `audit_events` would mix immutable telemetry with a mutable workflow. A dedicated `bug_reports` table keeps the ledger honest and lets users query "my open bugs" without scanning org feedback.

Keeping organization and project ids optional avoids forcing every daemon/CLI failure into a tenant. The authenticated user is enough to attribute and later find the report.

Ops still need a second lane: a global inbox, a suggested-priority document, and a human confirm step. Putting those fields on the same row keeps the reporter contract small (`status`, optional `priority` / `statusNote`) while admin APIs can store `triage_json` without promoting model output to product state. The model suggests; apply-triage is the confirmation write. Create and empty `POST .../triage` only enqueue a durable job so the HTTP path stays short. A worker writes the suggestion; operators confirm. 501 is reserved for a missing model base URL or API key, not for “we have not built a worker yet.”

That ops lane is a platform-operator job, not an organization entitlement. An org-scoped `console.bugs_ops` grant would make access depend on the selected tenant and on whoever can edit that org's entitlements. `/manage` plus a WorkOS→Ravi user mirror keeps staff access global.

Status follow is a push from the status mutation, not a poll of `/bugs/:id`. The filing installation registers for one `bugId`. Console fans out only to those rows so another laptop, another user, or a follower of a different report never sees the event. Agent Inbox already owns durable delivery; bug follow is a producer, not a second queue.

Follow-up diagnosis often arrives after the first dossier. Filing a second report splits the status feed and the audit trail. An append-only `bug_report_comments` row keeps one id, one status, and later evidence together. Idempotency lives on Console so CLI retries do not duplicate the note.
