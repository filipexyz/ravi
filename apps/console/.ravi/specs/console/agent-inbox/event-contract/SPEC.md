---
id: console/agent-inbox/event-contract
title: "Agent Inbox Event Contract"
kind: feature
domain: console
capability: agent-inbox
feature: event-contract
tags:
  - inbox
  - events
  - nats
  - triggers
owners:
  - ravi-console
status: draft
normative: true
---

# Agent Inbox Event Contract

## Intent

Inbox items MUST have a stable normalized contract that works for Console UI,
CLI polling, local persistence, NATS events, and trigger filters.

The contract MUST hide provider-specific details unless they are safe and
needed for routing.

## Event Identity

Every inbox item MUST expose:

```text
id
sequence
dedupeKey
eventType
category
severity
occurredAt
createdAt
```

`id` is the durable Console item id.

`sequence` is a monotonic ordering key.

`dedupeKey` is stable for the semantic event. Duplicate producer attempts MUST
resolve to the same inbox item.

`eventType` MUST be a dotted Ravi-owned name, for example:

- `pages.publish.completed`
- `pages.publish.failed`
- `pages.site.visibility.updated`
- `pages.access.requested` (`action_required`, in the page's organization) and
  `pages.access.approved` (targeted at the installation that asked); see
  `console/access`
- `mail.message.received`
- `page.comment.created` (targeted at the installation that published the
  commented version); see `console/pages/operator-overlay`
- `billing.quota.warning`
- `auth.cli.refresh_reuse_detected`
- `provider.connection.expired`
- `automation.run.failed`
- `watch.github.push.branch`
- `watch.github.pull_request.merged`
- `watch.console.bug.status`
- `bases.row.created`, `bases.row.updated`, `bases.row.archived`,
  `bases.row.restored`, `bases.rows.bulk_changed`,
  `bases.approval.requested`, `bases.approval.decided`,
  `bases.agent.requested`, `bases.agent.backfill`
- `library.skill.proposed`, `library.skill.proposal_published`,
  `library.skill.proposal_rejected`, `library.agent.proposed`,
  `library.agent.proposal_published`, `library.agent.proposal_rejected`

Provider-native event names MAY appear inside `source.providerEventType`, but
they MUST NOT be the primary `eventType`.

## Categories

Initial categories SHOULD include:

- `pages`
- `artifacts`
- `mail`
- `projects`
- `source_control`
- `billing`
- `auth`
- `security`
- `provider`
- `automation`
- `system`
- `bases`
- `library`

Category names MUST be lowercase NATS/filter-safe tokens.

## Severity

Severity MUST be one of:

- `info`
- `success`
- `warning`
- `error`
- `action_required`

`action_required` MUST be reserved for events that need a user or agent decision.
It MUST NOT be used for routine success notifications.

## Sensitivity

Sensitivity MUST be one of:

- `metadata`
- `customer_data`
- `secret_adjacent`
- `restricted`

`metadata` is safe operational metadata.

`customer_data` may include customer identifiers or content previews that are
authorized but sensitive.

`secret_adjacent` may reference secret-bearing systems without revealing the
secret.

`restricted` requires a follow-up authorized read API; the poll payload SHOULD
include only ids, types, coarse status, and Console links.

## Normalized Payload

The canonical NATS event data MUST use this shape:

```json
{
  "version": 1,
  "eventId": "inb_...",
  "sequence": 12345,
  "dedupeKey": "pages:publish:pub_123:failed",
  "eventType": "pages.publish.failed",
  "category": "pages",
  "severity": "error",
  "sensitivity": "metadata",
  "title": "Pages publish failed",
  "summary": "Publish to site-demo.ravi.page failed while writing the edge manifest.",
  "organization": {
    "id": "org_...",
    "slug": "namastex-hapvida",
    "name": "Namastex - Hapvida"
  },
  "project": {
    "id": "proj_...",
    "slug": "site-demo",
    "name": "site-demo"
  },
  "source": {
    "type": "page_publish",
    "id": "pub_...",
    "eventType": "page_site.edge_manifest_failed",
    "requestId": "req_..."
  },
  "actor": {
    "type": "cli",
    "id": "user-or-installation-id",
    "displayName": "Luis Filipe"
  },
  "target": {
    "type": "page_site",
    "id": "site_...",
    "ref": "site-demo"
  },
  "links": {
    "console": "https://console.ravi.bot/projects/site-demo/pages/site-demo",
    "page": "https://site-demo.ravi.page/"
  },
  "payload": {
    "status": "failed",
    "errorCode": "EDGE_MANIFEST_WRITE_FAILED"
  },
  "delivery": {
    "subscriptionId": "sub_...",
    "installationId": "ins_...",
    "pollId": "poll_...",
    "leaseId": "lease_..."
  },
  "occurredAt": "2026-05-14T12:00:00.000Z",
  "createdAt": "2026-05-14T12:00:01.000Z"
}
```

For a new-mail item, the normalized payload SHOULD look like:

```json
{
  "version": 1,
  "eventId": "inb_...",
  "sequence": 12346,
  "dedupeKey": "mail:message:org_123:msg_123:received",
  "eventType": "mail.message.received",
  "category": "mail",
  "severity": "info",
  "sensitivity": "restricted",
  "title": "New email received",
  "summary": "New inbound email for agent@example.com.",
  "organization": {
    "id": "org_...",
    "slug": "namastex-hapvida",
    "name": "Namastex - Hapvida"
  },
  "project": {
    "id": "proj_...",
    "slug": "site-demo",
    "name": "site-demo"
  },
  "source": {
    "type": "mail_message",
    "id": "msg_...",
    "eventType": "mail.message.ingest",
    "requestId": "req_..."
  },
  "target": {
    "type": "mailbox",
    "id": "box_...",
    "ref": "agent@example.com"
  },
  "links": {
    "console": "https://console.ravi.bot/projects/site-demo/mail/messages/msg_..."
  },
  "payload": {
    "mailboxId": "box_...",
    "mailboxAddress": "agent@example.com",
    "messageId": "msg_...",
    "threadId": "thr_...",
    "direction": "inbound",
    "status": "received",
    "receivedAt": "2026-05-14T12:00:00.000Z",
    "sizeBytes": 12345,
    "hasEncryptedSubject": true,
    "hasEncryptedBody": true,
    "attachmentCount": 2,
    "hasAttachments": true
  },
  "delivery": {
    "subscriptionId": "sub_...",
    "installationId": "ins_...",
    "pollId": "poll_...",
    "leaseId": "lease_..."
  },
  "occurredAt": "2026-05-14T12:00:00.000Z",
  "createdAt": "2026-05-14T12:00:01.000Z"
}
```

The payload MUST be JSON-serializable.

`links` MAY be either a keyed object for legacy Console surfaces or an array of
link objects for provider-watch events. Watch events SHOULD use an array such as
`[{ "label": "GitHub", "provider": "github", "url": "https://github.com/..." }]`
so local bridges can preserve links without provider-specific object handling.

Top-level fields MUST remain stable so current Ravi trigger filters can match:

```text
data.eventType == "pages.publish.failed"
data.category == "pages"
data.severity == "error"
data.project.slug == "site-demo"
```

## NATS Subject

The local Ravi bridge MUST publish the canonical event on:

```text
ravi.console.inbox.item
```

The local Ravi event stream configuration SHOULD include:

```text
ravi.console.>
```

The bridge MUST NOT emit duplicate category subjects in v1. If future category
subjects are added, trigger dedupe MUST exist first.

## Redaction Rules

Inbox payloads MUST NOT include:

- bearer tokens or refresh tokens;
- WorkOS tokens or cookies;
- API keys, webhook secrets, or provider OAuth tokens;
- signed upload/download URLs;
- R2 bucket keys when they reveal private object paths;
- raw email body, raw MIME, decrypted attachment content, or raw headers;
- raw provider webhook bodies unless explicitly redacted and classified.

Mail events SHOULD include mailbox id/address, message id, thread id, direction,
received time, size, coarse status, and encrypted-content availability flags.
They MAY include attachment count/status metadata, but MUST NOT include
attachment object plaintext, raw attachment bytes, signed URLs, or R2 object
keys.
They SHOULD include authorized safe preview only when Mail policy explicitly
allows it.

Pages events MAY include public URLs, route paths, status, release number,
visibility, error code, object count, and byte count. Private object URLs MUST
NOT be included.

## Source Mapping

The first producers SHOULD map existing source actions as follows:

```text
audit_events.action = page_site.created
  -> pages.site.created

audit_events.action = page_site.visibility_updated
  -> pages.site.visibility.updated

audit_events.action = page_site_release.activated
  -> pages.release.activated

audit_events.action = page_site.edge_manifest_failed
  -> pages.publish.failed

mail.message.ingest hook with status = created
  -> mail.message.received

mail_delivery_events.event_type = received
  -> mail.message.received, only when it represents the first durable inbound
     message event and not a duplicate delivery notification

audit_events.action = cli_session.refresh_reuse_detected
  -> auth.cli.refresh_reuse_detected

bug_reports.status change via updateBugReportStatus or apply-triage
  -> watch.console.bug.status, one item per bug_report_subscriptions row
     for that bugId. Payload is { bugId, status, previousStatus, title,
     consoleUrl, reporterUserId, priority? }. targetType is
     local_installation. Do not emit on triage-store or unchanged status.

base row create, update, archive, or restore, and a confirmed property
type or includeTime migration (console/bases)
  -> bases.row.created | bases.row.updated | bases.row.archived |
     bases.row.restored (a migration emits bases.row.updated for each
     changed active row), written in the row write or migration
     transaction. One item per active subscription (an installation has at
     most one unfiltered subscription per base), only while the subscriber still holds manage access:
     the subscription is active; the installation is active, not revoked,
     and in the base organization; and the subscribing user is active, an
     active member of the organization, and either an org owner, admin, or
     developer or an active project_admin or developer of the base's
     project. A demoted subscriber's subscription stays active but
     receives nothing. Payload is { baseId, baseSlug, projectId, rowId,
     version, schemaVersion, changedPropertyCount, surface }, with no
     property values or keys. A single request that changes more than 50
     rows emits one bases.rows.bulk_changed item per subscription instead,
     with payload { baseId, baseSlug, projectId, rowCount, schemaVersion,
     surface }. targetType is local_installation, sensitivity metadata,
     severity info, links [] (items do not link to the Console Bases screen).
     dedupeKey bases:row:<rowId>:v<version>:<verb>:<installationId>; bulk
     bases:rows:<baseId>:<firstRowId>:v<version>:<verb>:<rowCount>:bulk_changed:<installationId>.

base row write that moves an approval property into a state, or sets an
agent property to pending (console/bases)
  -> bases.approval.requested (state pending) | bases.approval.decided
     (state approved or rejected) | bases.agent.requested, in the same
     transaction and under the same subscriber rules as the row items,
     one item per property. Approval payload is the row payload plus
     { propertyId, state } (never the decision note); agent payload is the
     row payload plus { propertyId, inputsHash }. dedupeKey
     bases:approval:<rowId>:v<version>:<propertyId>:requested|decided:<installationId>
     and bases:agent:<rowId>:v<version>:<propertyId>:requested:<installationId>.
     An agent fill emits only bases.row.updated. Bulk writes (over 50 rows)
     emit no per-row approval or agent items.

agent property created on a base with active rows, or a bulk write that
requests an agent property (console/bases)
  -> bases.agent.backfill, one per property and subscription. Payload
     { baseId, baseSlug, projectId, propertyId, rowCount, schemaVersion }.
     dedupeKey bases:agent_backfill:<baseId>:<propertyId>:<anchor>:<installationId>,
     where anchor is s<schemaVersion> for a new property and
     bulk:<firstRowId>:v<version>:<rowCount> for a bulk write.

Bases subscriptions MAY be filtered by view, properties, and event kinds
(console/bases, Filtered Subscriptions). Filtering is decided by the
Console at emit time; the OSS runner never filters. A filtered
subscription's items append :<subscriptionId> to every bases dedupeKey above
and add subscriptionId to the payload, so one installation can hold several
subscriptions to the same base. Unfiltered subscriptions keep the keys and
payloads above.

page_comments insert through the Pages operator overlay (comment or reply)
  -> page.comment.created, one item targeted at the local installation that
     uploaded the commented artifact version, only while that installation is
     active, not revoked, in the site organization, and its user can read the
     project. Payload { pageId, siteId, orgId, projectId, host, path, routeId,
     routePath, releaseId, commentId, parentId, body, url, author, target }.
     category pages, severity info, sensitivity customer_data, links
     [{ label: "Page", url }]. dedupeKey
     page:comment:<orgId>:<commentId>:created:<installationId>.
```

Mappings MUST be explicit and covered by tests. Unknown audit actions MUST NOT
be promoted automatically.

## Acceptance Criteria

- A trigger can filter on category, event type, severity, and project slug
  without parsing nested provider blobs.
- A duplicate source event attempt resolves to one inbox item.
- A security-sensitive item can be delivered with `restricted` payload and a
  Console link without leaking secret material.
- A new inbound Mail message produces `mail.message.received` with no plaintext
  subject, body, headers, raw MIME, attachment bytes, signed URLs, or decrypted
  attachment objects in the inbox payload.
- The NATS event is stable enough for users to write durable `ravi triggers`.
