---
id: console/surfaces
mode: checks
---

# Console Surfaces Checks

Before adding or changing a Console surface, verify:

- The surface has a stable id.
- Hostname matching is explicit and does not infer privileged surfaces from
  arbitrary hostnames.
- Surface resolution includes request host, path, actor, organization, resource
  context, and feature access where applicable.
- Unknown hosts return a safe default or not-found-equivalent response.
- Surface selection does not grant authorization by itself.
- Internal/operator surfaces require explicit feature and capability access.
- Jarvis or assistant surfaces use the same action registry and authorization
  checks as the default Console.
- Custom Console host bindings require verified ownership and explicit org or
  product binding.

Before exposing tool discovery, verify:

- Every returned tool maps to a registered Console action.
- The resolver applies feature access, capabilities, workspace authorization,
  projection visibility, and URL resource context.
- Mutation tools declare risk and confirmation requirements.
- Hidden/internal/provider-webhook actions are not returned to normal users.
- Responses do not include raw provider payloads, tokens, cookies, secrets,
  billing internals, or cross-tenant identifiers.

Before changing navigation, verify:

- Navigation consumes resolved surface and feature/action metadata where
  available.
- User-facing nav remains compact and does not expose internal diagnostics by
  default.
- Links include useful hrefs for final users and avoid exposing implementation
  concepts that should be abstracted.
