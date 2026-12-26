---
id: console/mail
title: "Ravi Mail Plane"
kind: capability
domain: console
capability: mail
tags:
  - mail
  - agents
  - encryption
  - provider-neutral
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Mail Plane

## Intent

Ravi Mail Plane is the provider-neutral capability that gives Ravi agents
isolated email addresses, inbound mailboxes, outbound sending, threaded history,
attachments, audit, metering, and policy enforcement.

The product MUST expose Ravi concepts such as organization, project, agent,
mailbox, route, thread, message, attachment, delivery event, usage, and grant.
It MUST NOT expose provider implementation details such as Cloudflare, SES,
bucket names, worker ids, raw provider message ids, or provider routing rules in
user-facing surfaces.

## Product Boundary

Mail is not just notifications.

Ravi Mail MUST support both:

- inbound email as an agent interaction channel;
- outbound email composed by users or agents through explicit policy.

Every persisted email body, sensitive header, subject, raw MIME payload, parsed
body, and attachment MUST be encrypted before durable storage.

Ravi operators MUST NOT be able to read customer email content through database
queries, object storage browser, provider dashboards, logs, or support tooling.
The only allowed plaintext exposure is inside an authorized runtime operation
that has scoped mailbox access through Ravi policy.

## Core Model

The model SHOULD include:

```text
mail_domains
  id
  organization_id
  domain_claim_id nullable
  domain
  ownership_mode
  status
  provider_adapter
  ownership_status_json
  inbound_status_json
  outbound_status_json
  dns_status_json
  auth_status_json
  metadata_json
  created_at
  updated_at

mailboxes
  id
  organization_id
  project_id nullable
  agent_id nullable
  local_part
  domain_id
  address
  status
  default_visibility
  key_scope
  created_by_user_id nullable
  created_at
  updated_at

mail_routes
  id
  organization_id
  domain_id
  mailbox_id nullable
  match_type
  pattern
  action
  priority
  status
  policy_json
  created_at
  updated_at

mail_threads
  id
  organization_id
  project_id nullable
  mailbox_id
  contact_id nullable
  subject_cipher_ref
  normalized_subject_hash
  status
  last_message_at
  created_at
  updated_at

mail_messages
  id
  organization_id
  project_id nullable
  mailbox_id
  thread_id nullable
  direction
  provider_adapter
  provider_message_ref_hash
  internet_message_id_hash
  from_hash
  to_hashes_json
  subject_cipher_ref
  raw_mime_cipher_ref
  parsed_body_cipher_ref
  headers_cipher_ref
  status
  size_bytes
  received_at nullable
  sent_at nullable
  created_at
  updated_at

mail_attachments
  id
  organization_id
  project_id nullable
  mailbox_id
  message_id
  filename_cipher_ref
  content_type
  size_bytes
  sha256
  object_cipher_ref
  status
  created_at
  updated_at

mail_delivery_events
  id
  organization_id
  mailbox_id
  message_id nullable
  event_type
  provider_adapter
  provider_event_ref_hash
  status
  occurred_at
  metadata_json
  created_at

mail access assignment
  derived from Ravi agent/project permission service in v1
  no dedicated mail grants product surface
```

## Addressing

Ravi SHOULD support three address modes:

- explicit mailbox: `agent-name@domain`;
- subaddressing: `agent-name+context@domain`;
- catch-all routing: any unmatched address on a managed domain can be routed to
  a configured mailbox or rejected.

Ravi MUST support two domain ownership modes:

- Ravi-managed domains, where Console can create addresses under a Ravi-owned
  domain;
- customer-managed domains, where the customer brings a custom domain and
  verifies DNS ownership before Ravi can receive or send mail for it.

Customer-managed ownership verification is shared across Console products and is
governed by `console/domains`. Ravi Mail MUST treat a customer-managed
`mail_domains` row as a Mail binding/capability on top of that organization
domain claim, not as the root owner of the domain.

The initial Ravi-managed domain MUST be `ravi.bot`. `ravi.so` is reserved
for the Ravi platform brand and surfaces such as `link.ravi.so` (Ravi
Connectors); it MUST NOT be the default mail apex. `ravi.page` is reserved
for hosted artifacts/sites and MUST NOT become the default agent mailbox
namespace unless explicitly revisited.

Custom domains (BYO domain) are a planned capability: organizations will
register their own domain, prove ownership via DNS records, and create
mailboxes under that domain. The provider adapter MUST treat them as
`mail_domains` with the customer-managed lifecycle described under
`custom-domains/SPEC.md` and `provider-adapters/SPEC.md`. Suffix rules and
other Ravi-managed defaults do NOT apply to customer-managed domains.

`+` in an address local part is reserved for subaddressing. It MUST NOT be used
as the canonical mailbox identity in v1 because Ravi already treats
`base+tag@domain` as delivery to `base@domain` with an extra tag. A UX alias
such as `agent+org@ravi.bot` MAY be introduced later through an explicit alias
or route table, but the durable mailbox record MUST use a collision-safe
plus-free local part until aliases are modeled.

### Mandatory Org-Slug Suffix

Every Ravi-managed mailbox local part MUST end with `-<orgSlug>`. Console and
the CLI MUST append the active organization's slug as a `-<slug>` suffix to the
user-supplied local part during mailbox creation. The append step MUST be
idempotent: if the input already ends with `-<orgSlug>`, the suffix MUST NOT be
duplicated (e.g. `luis-acme` stays `luis-acme`, never `luis-acme-acme`).

The suffix rule keeps managed mailboxes globally unique on `ravi.bot` without
exposing one tenant's slug inventory through "address unavailable" errors and
gives each managed mailbox a stable owner pointer in its address.

Managed agent mailbox suggestions SHOULD therefore use a plus-free canonical
local part with the mandatory org-slug suffix, for example
`agent-org@ravi.bot`. The selected exact format MUST be generated by Console
from normalized organization and agent slugs, remain globally unique on the
managed domain, and never expose another tenant's slug availability through
detailed errors.

Console SHOULD let authorized organization admins create new mailboxes from the
UI after the target domain is verified and entitled.

Authorized mail managers MUST be able to disable a managed mailbox without
deleting encrypted historical messages. Disabling a mailbox MUST:

- require the same mail manage authorization as mailbox creation;
- be idempotent when the mailbox is already disabled or deleted;
- set the mailbox status to `disabled`;
- disable active routes bound to that mailbox;
- remove or disable the provider-side inbound routing rule when the provider
  supports direct mailbox rules;
- return only sanitized Ravi-owned mailbox/route status metadata, never
  provider tokens, provider dashboard ids, raw provider payloads, plaintext
  email content, or encrypted body refs.

Hard deletion of mailbox rows, message rows, encrypted payloads, or audit
history MUST NOT be exposed as the default mailbox cleanup operation.

Console MUST expose a mail management surface where authorized users can see
managed domains, mailboxes, routes, recent message metadata, and mailbox/agent
scope without decrypting message body, subject, sensitive headers, or plaintext
external participants by default.

Address creation MAY feel unlimited to the user, but internally it MUST remain
policy-bound by domain, organization, project, agent, abuse limits, and billing
entitlements.

Ravi MUST reserve system local parts such as `postmaster`, `abuse`, `mailer-daemon`,
`security`, `admin`, and future compliance addresses.

### Custom Domains

Customer-managed (BYO) mail domains are deferred for the current self-serve
release. The active custom-domain implementation is Pages-only under
`console/domains`.

Mail custom domains MUST NOT be exposed in the Console Domains UI or public
domain binding API until Ravi selects and implements a dedicated inbound
architecture, such as Ravi-operated MX hosts or a provider inbound adapter that
can receive mail for customer domains without requiring Ravi to control the
customer's Cloudflare zone.

When reintroduced, customer-managed mail domains remain organization-level
resources governed by `console/mail/custom-domains`.

The first self-serve customer-domain release SHOULD use delegated subdomains
such as `mail.customer.com`, not apex-domain takeover, unless a later spec
explicitly approves apex support with migration and coexistence checks.

Customer-managed domains MUST:

- bind to a globally exclusive organization domain claim across non-deleted
  states;
- prove ownership before inbound or outbound enablement;
- track ownership, inbound routing readiness, and outbound sending readiness as
  separate state;
- avoid the Ravi-managed `-<orgSlug>` suffix rule;
- create customer-visible mailboxes with the chosen local part;
- route through Ravi `mail_routes`, not provider mailbox rules;
- be entitlement-gated before public self-serve creation.

Custom-domain public errors MUST NOT reveal whether another organization owns or
is verifying the requested domain.

Catch-all routing SHOULD be enabled for the Ravi-managed `ravi.bot` domain
so new Ravi addresses do not require provider-side reconfiguration.
Provider-level catch-all MUST NOT mean all inbound mail is accepted into a
mailbox. Ravi routing MUST accept only configured addresses, aliases, or route
patterns, and reject or drop unmatched mail before expensive parsing or agent
notification.

For customer-managed domains, catch-all SHOULD be configurable by the customer
when the plan/policy allows it.

Lower-tier or managed plans MAY restrict catch-all, custom routes, retention,
and outbound automation defaults. Enterprise/internal plans MAY expose the full
configuration surface while usage telemetry matures.

## Mailboxes And Access Shape

Mailboxes are shared resources, not one-agent inboxes.

A mailbox MAY be accessible by multiple agents and users.

An agent MAY have access to multiple mailboxes.

A mailbox MAY exist without a bound agent, such as `finance@customer.com` when
`customer.com` is the exact bound routable Mail domain, or
`support@mail.customer.com` when `mail.customer.com` is the delegated bound Mail
domain. The mailbox may later be granted to one or more agents.

Mailbox groups or "email lists" SHOULD be modeled as explicit collections or
labels over mailboxes and routes, not as implicit provider groups. The product
SHOULD let users organize multiple mailboxes without changing the underlying
authorization model.

## Agent Operations

Agents MAY:

- list mailboxes they are explicitly granted to access;
- search metadata and threads through allowed indexes;
- request scoped decrypt of message content;
- draft replies;
- send new messages;
- attach files;
- classify inbound mail;
- create tasks, CRM events, or contact timeline events from mail.

Agents MUST NOT:

- read mail from another organization;
- infer another mailbox exists through error details;
- decrypt content without an active grant;
- send as an address they are not explicitly authorized to use;
- bypass suppression, bounce, unsubscribe, or outbound abuse checks.

If an agent is configured with outbound access to a mailbox, it MAY send
automatically from that mailbox. Draft/approval is not required for v1, but MAY
be introduced later as a mailbox policy.

Each agent SHOULD have a default mailbox for outbound mail. When an agent or CLI
needs to send from a different authorized mailbox, the caller SHOULD pass an
explicit `from` mailbox.

## Storage And Processing Flow

Inbound:

```text
provider inbound event
  -> mail ingress adapter
  -> route lookup
  -> abuse and size checks
  -> encrypt raw MIME before any durable write
  -> persist encrypted inbound message metadata through Console ingest
  -> enqueue parse/classify job
  -> decrypt raw MIME only inside the queue worker runtime
  -> encrypt parsed subject, headers, body, and attachment payloads
  -> update the existing message with parsed cipher refs
  -> emit audit and usage events
  -> notify authorized agent/session
```

The ingress Worker MUST NOT persist plaintext raw MIME, subject, body,
addresses, or attachment names in R2, queues, logs, or Console payloads.

The ingress Worker MUST call the Console internal ingest API after encrypted raw
MIME storage succeeds. This makes the message visible as metadata even if parse
is delayed.

The ingest response is authoritative for provider-delivery idempotency. When it
returns `created = false`, it MUST also return the canonical Ravi `messageId`.
The Worker MUST accept that duplicate without enqueueing another parse job or
usage event. If its temporary message id differs from the canonical id, it
SHOULD best-effort delete the temporary encrypted objects after the canonical
response is received. Concurrent inserts that lose the provider-ref uniqueness
race MUST resolve to the canonical message instead of returning a 5xx.

The parse queue consumer MUST be idempotent. Replaying a parse job for the same
message MUST update encrypted parsed payload refs and attachments without
duplicating the inbound message record.

Parsed attachment persistence is part of the same parse contract. The parse
consumer MUST send the Console internal ingest API an `attachments[]` list with
Ravi-owned attachment ids, encrypted filename cipher refs when present,
encrypted object cipher refs, content type, size, SHA-256, scan status, and
sanitized scan metadata. Console MUST persist that list as attachment records
scoped to the same organization/mailbox/message. Replaying a parse for the same
message MUST replace that message's attachment list instead of appending
duplicates.

Inbox and delivery events MUST NOT include raw attachment bytes, signed object
URLs, R2 keys, or decrypted attachment content. They MAY include attachment
metadata that is safe for triage and local mailbox projection: attachment id,
filename when explicitly decrypted through an authorized Mail read boundary,
content type, size, SHA-256, status, and remote provider provenance.

The MIME parser MUST decode RFC 2047 encoded headers and body transfer
encodings before parsed payload encryption. Quoted-printable and base64 text
parts MUST be converted to bytes first, then decoded with the declared MIME
charset, falling back to UTF-8 only when the charset is absent or unsupported.
Non-ASCII subject/body examples such as `Anotações` MUST NOT be stored as
mojibake such as `AnotaÃ§Ãµes`.

## Model Armor Guardrail Gate

When Model Armor is configured for Ravi Mail, inbound messages MUST be screened
after encrypted raw MIME is decrypted and parsed, and before the parsed message
is delivered to agents, triggers, or local inbox exports.

The guardrail gate MUST evaluate both message content and supported
attachments:

- content scan: subject, decoded text body, and a normalized text projection of
  HTML body. The projection removes tags only: the text inside `script` and
  `style` elements stays, and a `<` that does not start a tag (a letter, `/`,
  `!` or `?` after it, as in the HTML tokenizer) or has no later `>` stays as
  text, so a malformed raw-text span or a stray `<` cannot hide visible text
  from the scan. Known limit: a tag-like `<x …>` inside an element a browser
  shows as text (`textarea`, `title`, `xmp`, `plaintext`) is removed from the
  scan, and attribute text (`alt`, `title`) is not scanned. The larger text counts toward the request size limit;
  past it the content is `skipped_size_limit`, never clean;
- attachment scan: each supported attachment as a Model Armor byte item;
- unsupported attachment scan: record `unsupported` and keep the attachment in
  `unscanned` or `quarantined` state according to policy.

Model Armor input mapping:

- message content MUST use `sanitizeUserPrompt` with `userPromptData.text`;
- supported attachments MUST use `sanitizeUserPrompt` with
  `userPromptData.byteItem`;
- plaintext attachments SHOULD use `PLAINTEXT_UTF8`;
- PDF attachments SHOULD use `PDF`;
- Word attachments SHOULD use `WORD_DOCUMENT`;
- Excel attachments SHOULD use `EXCEL_DOCUMENT`.
- PowerPoint attachments SHOULD use `POWERPOINT_DOCUMENT`;
- `.txt` attachments SHOULD use `TXT`;
- `.csv` attachments SHOULD use `CSV`.

Model Armor byte-item type is explicit. Ravi MUST map attachment content type
and filename extension to a supported `byteDataType`; it MUST NOT rely on Model
Armor to infer file type. If type inference is ambiguous, the scan result MUST
be `unsupported`.

Model Armor size limits MUST be checked before calling the API. Content or
attachments larger than the configured Model Armor request limit MUST NOT be
treated as clean. They MUST be recorded as `skipped_size_limit` and then
delivered or quarantined according to the selected unscanned-content policy.
Production enforcement SHOULD default that policy to quarantine for enabled
Model Armor gates.

The gate MUST persist only sanitized guardrail metadata, never raw email body,
raw attachment bytes, raw sender address, raw recipient address, or raw provider
payload. Stored guardrail metadata MAY include:

- provider name `model_armor`;
- template id and location;
- mode `monitor`, `quarantine`, or `reject`;
- `filterMatchState`;
- `invocationResult`;
- matching filter names such as `pi_and_jailbreak`, `malicious_uris`, `rai`,
  `sdp`, `csam`, or `virus_scan`;
- per-attachment scan status, attachment id, content type, size, and sha256.

The default launch mode SHOULD be `monitor`. In `monitor` mode, matched content
is delivered with guardrail metadata attached to internal diagnostics. In
`quarantine` mode, matched content MUST remain encrypted and visible only to
authorized mail readers; it MUST NOT be delivered to agents, triggers, or local
inbox exports. `reject` mode MUST only be used at an ingress point that can
truthfully reject SMTP delivery before final acceptance.

When Model Armor is explicitly enabled but configuration is invalid or missing,
the gate MUST NOT silently behave as disabled. It MUST persist a `failed`
guardrail result with a sanitized reason and apply the configured fail policy.
If the fail policy is absent, the default MUST be fail-closed.

If Model Armor is unavailable, Ravi Mail MUST use an explicit fail policy:

- `fail-open`: deliver normally and persist a guardrail `skipped` result;
- `fail-closed`: quarantine and persist a guardrail `failed` result.

The selected fail policy MUST be environment/config driven and auditable.

For data residency, the Model Armor client SHOULD use the regional endpoint for
the configured location when available, instead of relying on a global endpoint
for prompt or attachment sanitization.

The Console internal ingest contract MUST accept only Ravi-compatible
`cipherRef` objects. `cipherRef` objects MUST include at least:

- `schemaVersion`
- `ciphertextRef`
- `algorithm`
- `wrappedKeyRef`
- `aadHash`
- `keyVersion`
- `createdAt`

Provider-specific storage keys MAY exist inside the private encrypted payload
metadata, but user/CLI/agent responses MUST expose only Ravi mail resources.

The CLI and SDK MAY list message metadata before parse completes. Reading
message content MUST require a parsed cipher ref, or an explicit raw MIME
payload request for debugging/validation.

The CLI and SDK MUST expose an explicit authorized attachment metadata endpoint
for a message. That endpoint MAY decrypt attachment filenames for authorized
mail readers, but it MUST NOT return attachment object plaintext by default.
Attachment bytes require a separate explicit read/download operation with the
same mailbox read authorization, decrypt audit, and output size controls.

Outbound:

```text
agent/user compose request
  -> policy and grant check
  -> render and validate MIME
  -> encrypt outgoing message copy
  -> provider send adapter
  -> delivery/suppression events
  -> audit and usage events
```

## Implementation Order

Ravi Mail MUST be implemented server-first.

The first production slice MUST build and validate:

- Console storage schema, migrations, and repositories;
- server-side domain, mailbox, route, message, and delivery APIs;
- SDK/service contracts used by Console UI, agents, Workers, and future CLI;
- encryption/key metadata boundaries;
- provider adapter interfaces;
- internal Worker/Console integration contracts;
- audit and metering events.

The CLI MUST be the final consumer surface in this sequence. It MAY be planned
in parallel and SHOULD reuse the existing local Console auth configuration for
tests, but CLI commands MUST NOT become the place where product semantics,
provider logic, encryption rules, or policy decisions are first implemented.

Every implementation task MUST start from a test or contract that can run
locally. A task is not ready to dispatch unless its acceptance checks identify
the files, API boundary, and failure modes it owns.

## Acceptance Criteria

- An organization can own one or more verified mail domains.
- A project or agent can own one or more isolated mailboxes.
- Multiple agents can access the same mailbox.
- One agent can access multiple mailboxes.
- Mailboxes can exist without direct agent ownership.
- A mailbox can receive, store, parse, and expose email only through policy.
- A mailbox can send email only through explicit outbound send permission.
- Email content and attachments are never persisted in plaintext.
- Provider adapters can be swapped without changing the Ravi mail model.
- Every read, decrypt, send, route change, and key operation is auditable.
- Ravi-managed and customer-managed domains can both create isolated mailboxes.
- `ravi.bot` can receive configured mailbox addresses without
  provider-side changes for every new local part.
- Mailbox creation auto-appends `-<orgSlug>` to the user-supplied local part
  and is idempotent (no `-<orgSlug>-<orgSlug>` duplication).
