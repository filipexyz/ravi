# Runbook

## Inspect Usage

1. Open Console Billing for the target organization.
2. Check usage metric cards grouped by metric key and unit.
3. For asset-level debugging, query `usage_events` by `organization_id`,
   `site_id`, `publish_id`, `artifact_version_id`, or `asset_id`.
4. For served traffic debugging, query `pages.requests.public`,
   `pages.requests.private`, `pages.bytes_served`,
   `pages.resolve.fallbacks`, and `pages.private_auth_checks`.

## Verify Worker Metering

1. Confirm the Worker has the Console URL and internal control token.
2. Confirm production has the usage queue and dead-letter queue configured.
3. Request a public asset and verify request and byte usage events.
4. Request an asset that misses the edge manifest and verify a resolve fallback
   event.
5. Request a private route with a valid Pages session and verify private request
   and auth-check events.
6. Confirm failed metering delivery does not change the page response.

## Verify Queue Delivery

1. Confirm the serving Worker has a producer binding for the usage queue.
2. Confirm the same Worker has a queue consumer with bounded batch size, retry
   limit, and dead-letter queue.
3. Generate several public requests.
4. Confirm viewer responses do not wait on Console usage ingest.
5. Confirm Console receives fewer ingest requests than served object requests
   once batches are full or time out.
6. Confirm `usage_events` contains stable idempotency keys after retries.
7. Inspect the dead-letter queue if usage events stop increasing while Worker
   requests continue increasing.

## Reconcile Provider Costs

1. Pull provider-side usage exports outside the user-facing request path.
2. Map provider facts into Ravi metric keys.
3. Store only safe internal evidence in `evidence_json`.
4. Write or refresh `usage_rollups` for billing windows.
5. Compare rollups to entitlements/quotas before enabling enforcement.

## Investigate Missing Usage

1. Confirm the publish completed and has `page_publish.completed` audit.
2. Check for `pages.asset_stored`, `pages.manifest_stored`, and
   `pages.release_activated` usage events with the same request id.
3. For served traffic, check queue backlog and dead-letter messages before
   debugging Console.
4. If usage is missing but publish completed, treat it as an operator incident
   before relying on quota enforcement.
