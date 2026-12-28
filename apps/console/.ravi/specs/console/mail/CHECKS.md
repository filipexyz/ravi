# Checks

- User-facing mail APIs expose Ravi concepts, not provider implementation names.
- Every mail table has `organization_id`.
- Project-scoped mail resources validate project ownership against organization.
- Mailbox routes cannot leak whether another organization's mailbox exists.
- Message content, subject, sensitive headers, raw MIME, and attachments are
  encrypted before durable storage.
- List/search surfaces use metadata and indexes, not broad decrypt.
- Every decrypt emits audit.
- Every outbound send checks mailbox grant, policy, suppression, quota, and
  idempotency.
- Provider ids are stored only as hashed or internal evidence where possible.
- Usage events are recorded for inbound messages, outbound messages, bytes
  stored, attachments, parser jobs, and provider delivery events.
- Server-side SDK/service contracts are implemented and tested before any CLI
  command depends on them.
- Mailbox disable is idempotent, requires mail manage authorization, disables
  the mailbox, disables active mailbox routes, syncs provider inbound routing
  when configured, and returns only sanitized Ravi-owned status metadata.
- Mailbox disable does not hard-delete mailbox rows, message rows, encrypted
  payloads, or audit history.
- Customer-managed domains are organization-level resources with globally unique
  non-deleted claims.
- Customer-managed mail domains bind to `console/domains` root claims instead of
  implementing a competing Mail-only ownership store.
- Ravi-managed shared domains such as `ravi.bot` remain multi-org and still
  apply the mandatory `-<orgSlug>` suffix.
- Customer-managed mailbox creation never appends the Ravi-managed org suffix.
- Customer-domain lifecycle separates ownership verification, inbound readiness,
  and outbound readiness.
- Customer-domain provider setup routes the domain/subdomain to the Ravi Mail
  Worker and does not create one provider routing rule per mailbox.
- Custom-domain Mail setup does not mutate Pages site, edge route, TLS, release,
  cache, or private access state.
- Custom-domain creation, catch-all, mailbox count, route count, and outbound
  enablement are entitlement-gated.
- Custom-domain public APIs and UI do not leak provider ids, raw provider
  payloads, DNS secrets, or cross-org ownership details.
- CLI work is blocked until domain, mailbox, route, message, decrypt, send,
  audit, and metering service tests pass locally.
- Implementation tasks name their owned test files before code changes start.
- Worker route resolve sends `rawSize` and consumes `accept/drop/reject` from
  the Console internal route API.
- Worker stores encrypted raw MIME before calling ingest, and does not enqueue
  parse jobs until ingest succeeds.
- Worker treats `created=false` plus the canonical `messageId` returned by
  ingest as a duplicate provider delivery: it does not enqueue parse, does not
  meter the delivery again, and best-effort deletes temporary encrypted objects
  written under the discarded message id.
- Concurrent inbound inserts resolve uniqueness conflicts to the existing
  provider-ref message instead of turning an accepted duplicate into a 5xx.
- Queue consumer replays are idempotent for the same message id/provider ref.
- Parsed ingest persists attachment metadata/cipher refs and replay replaces the
  message's attachment list instead of appending duplicates.
- Ingest rejects `cipherRef` values missing the Ravi-compatible envelope fields.
- Message list works before parse completes; message read requires an explicit
  encrypted payload ref and does not fall back to plaintext.
- Message attachment list works only through an authorized mail read boundary,
  may decrypt filenames, and never returns attachment object plaintext by
  default.
- When Model Armor is enabled, inbound content is scanned after MIME parse and
  before agent/trigger/local inbox delivery.
- The HTML projection Model Armor scans keeps the text inside `script` and
  `style` elements (tags removed only), so a malformed raw-text span cannot
  hide reader-visible text from the scan (`model-armor.test.ts`, "keeps text
  that a malformed script or style span would hide"), and it is built in linear
  time ("builds the scan input in linear time for a crafted body").
- Model Armor scans subject/body text and every supported attachment; unsupported
  attachments are recorded as unsupported and remain unscanned or quarantined by
  policy.
- Model Armor attachment mapping covers plaintext, PDF, Word, Excel,
  PowerPoint, TXT, and CSV byte item types.
- Model Armor calls enforce configured request/file size limits; oversized
  content and attachments are recorded as `skipped_size_limit`, never as clean.
- Model Armor enabled with missing project/location/template/auth config records
  a sanitized failed guardrail result and does not silently deliver as disabled.
- Model Armor unsupported or oversized attachment defaults to quarantine unless
  an explicit allow policy is configured for the unscanned content risk.
- Model Armor attachment scans use bounded concurrency and service-account token
  cache so multi-attachment mail does not serialize every remote call or mint an
  OAuth token per parsed message.
- Model Armor results persist only sanitized metadata: filter states, template
  ids, attachment ids, content types, sizes, hashes, and scan status. Raw content,
  raw addresses, and raw attachment bytes never enter logs or metadata.
- `monitor`, `quarantine`, `reject`, `fail-open`, and `fail-closed` behavior is
  covered by focused tests before enabling production enforcement.
- The Mail Worker sends `RAVI_MAIL_CONTROL_TOKEN` only to the origin of
  `RAVI_CONSOLE_API_URL`: `RAVI_MAIL_ROUTE_RESOLVE_PATH` and
  `RAVI_MAIL_INGEST_PATH` resolve through `consoleEndpoint`, and a value that
  leaves that origin makes the config invalid (`/health` answers 503, `email()`
  rejects with `mail_worker_misconfigured`, the queue retries) before any request.
  Guard: `workers/mail/src/index.test.ts`.
