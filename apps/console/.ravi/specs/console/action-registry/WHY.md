---
id: console/action-registry
mode: why
---

# Console Action Registry Rationale

## Why Not "CLI As The Source Of Truth"

Ravi's annotated CLI model is strong because it creates a stable, inspectable
operation registry. Console needs the same inspectability, but Console is a web
control plane with auth sessions, provider webhooks, edge calls, SDK clients,
TanStack state, and server-side resource guards.

If the CLI became the source of truth, frontend and server behavior would either
shell out to a process or duplicate CLI semantics in route handlers. Both make
latency, observability, error mapping, auth, and testing worse.

The better source of truth is a server-side action registry. CLI is one
projection.

## Why Action Metadata

Most Console feature work repeats the same scaffolding: route parsing, auth,
organization resolution, validation, feature checks, response shaping, audit,
frontend client calls, and CLI/app wrappers.

Action metadata lets those concerns be declared once and projected consistently.

## Why Keep Handlers In TypeScript

Handlers need direct access to Console services, transactions, auth context,
provider abstractions, and audit helpers. Keeping handlers in-process preserves
type safety and avoids CLI process boundaries in user-facing paths.

## Why Keep Feature Access Separate

Feature access answers whether a product surface is available to an organization
and role. It does not replace mutation-specific authorization.

Action registry composes with feature access by adding capability, resource, and
projection-level rules.

## Why Generate The SDK

Manual frontend fetchers drift from backend contracts. A generated SDK/TanStack
layer should make the common path faster: define action once, get typed calls,
stable query keys, and safer invalidation hints.
