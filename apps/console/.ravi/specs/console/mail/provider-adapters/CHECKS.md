# Checks

- No feature code imports provider SDKs outside adapter modules.
- Provider credentials use secrets, not plaintext vars.
- Provider ids are hashed/redacted before durable public-facing storage.
- Adapter limits are enforced before send.
- Adapter failures map to Ravi error codes.
- The Cloudflare adapter reports customer-managed manual MX-only onboarding as
  unsupported until a routable provider mode exists.
- Customer-managed Cloudflare setup requires a provider-backed routable domain
  mode, not only root ownership DNS verification.
- Usage events are provider-neutral.
- Tests cover Cloudflare adapter absence/failure without model changes.
