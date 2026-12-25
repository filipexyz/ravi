---
id: console/pages/selfhost
title: Pages single-installation runtime
kind: feature
domain: console
capability: pages
feature: selfhost
status: draft
normative: true
---

# Pages single-installation runtime

## Installation capability: Pages AI engine

Operator decision2026-10-23 09:34BRT removes this engine from task-bc849383 delivery.
`RAVI_PAGES_AI_ENABLED=0` MUST disable text, voice and askRavi admission, dispatch,
provider transport and resumed execution, independently of site metadata or
entitlement. Console OIDC and Bun selfhost default off; only explicit `1` enables
the optional shared engine. Unset Cloudflare/cloud configuration is unchanged.
Disabled responses use503/page_chat_engine_disabled before side effects. No
button, dock, voice session/alarm or login invitation may advertise this engine.
Pages SDK/widgets, connectors/exec and normal comments/publication/Bases remain.
Shared source/bundle/dependencies, Workflow world, persisted history and backups
are preserved; this is installation exclusion, not physical source expungement.
Historical selection/veracity FAIL is not fixed; veracity UI/API proposal cancelled.

Approved staging scope (task-bc849383, 2026-10-23) replaces Cloudflare hosting
bindings, not Pages product behavior. The existing request handler remains the
serving boundary. Console retains authorization, publication, releases, Bases,
chat messages and audit. This is not a static-file-server replacement.

- `RAVI_PAGES_HOSTED_DOMAIN` selects a DNS suffix (default `ravi.page`). A suffix
  match is never authorization: the active site, release, membership and resource
  policy MUST still resolve in Console. HTTPS and host-only Secure cookies remain.
- The Bun listener is internal-only behind a trusted private TLS proxy. The proxy
  MUST overwrite forwarded protocol headers and preserve the canonical Host.
  The listener MUST NOT be published externally; it trusts no browser-supplied
  identity header. Direct host publication binds to loopback only.
- S3-compatible private storage MUST preserve keys, bytes, HTTP/custom metadata,
  manifest barriers and immutable releases. No metadata-only production fallback.
- A persistent SQLite outbox on the Pages data volume retains metering delivery
  across restart. Delivery is at-least-once with existing event idempotency keys.
  Exhausted retries are retained for operator recovery, never silently discarded.
- Bun WebSockets reuse Console room authorization and the existing room protocol.
  They retain no messages. Restart closes sockets; panel catchup reads durable
  Console messages by sequence. This is one runtime instance, not a cluster.
- Voice retains the existing provider API and requires its own supported provider
  credential. DeepSeek text is not a substitute for the voice protocol. Durable
  state and alarms survive restart; in-memory sideband continuity is not promised.
- Captures use an isolated browser context, bounded concurrency/time, target-origin
  network allowlist and verified TLS (or explicitly configured certificate SPKI).
  They MUST NOT follow a Page redirect to arbitrary hosts or send viewer cookies
  to another origin. Sandbox must remain enabled for customer content.
- In single-tenant OIDC mode (`RAVI_AUTH_MODE=oidc`), each site/origin is ONE
  untrusted-code security boundary. Every route in a release MUST have identical
  effective connector grants (action id and revision, including always-allowed
  actions). An absent snapshot has the documented curated fallback; explicit
  empty `uses` permits only always-allowed actions. They MUST NOT be conflated.
- Publish, draft release creation and activation/rollback MUST reject a release
  containing incompatible route grants with `publish_origin_grants_conflict`
  before activating it. The publisher must use different sites/origins (currently
  different project-owned hosts). Equal-grant multi-route sites remain supported.
  Concurrent release assembly MUST hold the site lock before reading its current
  active routes, so concurrent publications cannot bypass this rule.
- The connector host MUST fail closed with `connector_origin_grants_conflict`
  if an existing release violates the rule. Missing or invalid route metadata
  MUST NOT silently grant a union or fall back to broad access. No Referer,
  browser-provided route path or readable route token can establish isolation.
- Distinct origins MUST retain host-only `__Host-` cookies and exact session-host,
  site and audience checks. Pages responses opt in to origin-keyed agent clusters
  to disable legacy `document.domain` relaxation. Console is a separate origin.
  Tests MUST distinguish a configuration refusal from runtime isolation proof.

Acceptance evidence separates unit/adapter tests from real integrated staging.
Production, real customer IdP and voice-provider acceptance are independent gates.
