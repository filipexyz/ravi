# Why

Billing cannot be added reliably after the fact if Pages traffic, stored bytes,
and publish operations are not attributable from day one.

The important abstraction is Ravi usage, not the cloud provider. Keeping
provider details out of product boundaries lets us change storage, edge, or
compute providers later without rewriting plans, quotas, CLI output, or customer
documentation.

Raw events give us auditability. Rollups give us affordable dashboards and quota
checks. Pricing can come later once the enterprise operating model is stable.

## Scale Strategy

Checked on 2026-05-11 against current public pricing docs.

The cheapest architecture is not "move everything to another host"; it is to
keep static/public serving on the edge, remove Console from the public hot path,
and deliver metering asynchronously in batches.

Relevant market facts:

- Cloudflare Workers Standard includes 10M requests/month and 30M CPU
  milliseconds/month, then bills roughly per additional request and CPU ms.
  Source: https://developers.cloudflare.com/workers/platform/pricing/
- Cloudflare R2 has no egress charge, with storage and request-operation based
  pricing. This is materially better for hosted artifacts than S3/CloudFront
  when bandwidth is the main growth vector.
  Source: https://developers.cloudflare.com/r2/pricing/
- Cloudflare Queues supports batching, retries, and dead-letter queues. The
  queue adds per-message operation cost, but it can collapse many viewer
  requests into far fewer Console ingest calls and DB write batches.
  Source: https://developers.cloudflare.com/queues/configuration/configure-queues/
- Vercel Functions are billed by invocation, active CPU, and provisioned memory;
  using Vercel as a per-view metering endpoint turns every artifact hit into
  application compute cost.
  Source: https://vercel.com/pricing
- AWS CloudFront flat-rate plans are attractive once traffic is predictable at
  large tiers, but they introduce a different provider stack and do not improve
  Ravi's current need for artifact-aware private auth and native usage events.
  Source: https://aws.amazon.com/cloudfront/pricing/

Decision:

- Keep Ravi Pages on Worker + object storage for now.
- Treat Cloudflare as an internal adapter, not as user-facing product language.
- Use the edge manifest for public route resolution.
- Keep private routes on Console resolve until we introduce short-lived edge
  authorization tokens with a clear revocation tradeoff.
- Move served-traffic metering from direct per-request Console POSTs to an
  optional queue-backed pipeline, with direct POST only as a local/dev fallback.

This is the lowest-complexity production path because it preserves current
security semantics, reduces Vercel/DB pressure, and does not force us to design
self-serve billing before enterprise usage telemetry is reliable.
