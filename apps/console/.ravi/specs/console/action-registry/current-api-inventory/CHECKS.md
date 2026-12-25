---
id: console/action-registry/current-api-inventory
mode: checks
---

# Current API Inventory Checks

Before starting the Console v1 implementation:

- Confirm `find src/app/api -name route.ts` still matches this inventory or
  update the snapshot.
- Classify every new route as one of: action, projection, legacy-adapter,
  manual-boundary, provider-webhook, worker, internal-browser, or
  bootstrap-admin.
- Do not generate user-facing SDK/tool entries for worker, provider-webhook, or
  bootstrap-admin routes by default.
- Keep protocol-specific wrappers manual for redirects, cookies, webhooks,
  control tokens, HMAC verification, and one-time secret/token responses.
- Split body-shape multiplexing such as `/api/cli/artifacts/publish` into
  explicit action ids before generating new clients.
- Keep `/api/cli/**` compatibility aliases until the OSS bridge is migrated.
- Keep `src/lib/auth/public-paths.ts` aligned with action auth envelopes during
  migration.
- Treat hardcoded shell nav and manual TanStack hooks as migration targets, not
  as the v1 source of truth.
