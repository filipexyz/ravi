---
id: console/action-registry
mode: checks
---

# Console Action Registry Checks

Before adding or migrating a Console API/action, verify:

- The action has a stable id in the `console.<domain>.<verb>` namespace.
- Pages in-page tools use `ravi.*` catalog ids from
  `console/pages/connectors`, not a dump of this registry.
- The action declares input, output, safe error codes, feature key, capability
  requirements, auth envelope, workspace resolver, and projection metadata.
- Mutations declare audit and idempotency behavior where applicable.
- Sensitive reads declare audit behavior where applicable.
- Frontend code calls the generated SDK/action client, not a CLI subprocess.
- CLI/app/tool exposure is opt-in and is not inferred merely from HTTP exposure.
- Tool exposure declares mutation risk and confirmation requirements.
- Cross-organization actions are internal/operator actions and coarsen
  not-found/forbidden errors unless the actor has internal diagnostic visibility.
- Generated TanStack query keys do not include secrets, raw tokens, cookies, or
  private payloads.
- Legacy manual route branches are not expanded when a registry action can model
  the new behavior.
- OSS bridge code consumes only the public contract and does not import
  proprietary Console policy.

Before generating projections, verify:

- Registry snapshot is deterministic.
- Duplicate action ids fail validation.
- Duplicate HTTP method/path projections fail validation unless explicitly marked
  as legacy aliases.
- Input/output schemas are JSON-safe for SDK/OpenAPI projection or explicitly
  marked as binary/streaming/CLI-incompatible.
- Provider webhook actions are excluded from user-facing SDK/tool manifests.
- Internal/admin actions are hidden unless the actor has internal feature and
  capability access.
