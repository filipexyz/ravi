---
id: console
mode: why
---

# Console Rationale

## Why `console.ravi.bot`

`platform.ravi.bot` sounds internal and generic. `console.ravi.bot` communicates that this is the operational control plane.

## Why Separate Product Names

The platform needs a clear vocabulary:

- Ravi Cloud is what customers buy.
- Ravi Console is where customers operate it.
- Ravi Pages is the hosted artifact product.
- Ravi Artifacts is the primitive shared with open-source Ravi.

This prevents open-source artifact functionality from accidentally inheriting commercial platform promises.

## Why Closed Specs

The hosting business includes pricing, quotas, operational strategy, private asset auth, runtime policies, and `ravi.page` infrastructure. Those decisions are commercial and should not become public contracts in `ravi.bot`.

## Why Internal Domain Models

Auth, billing, and hosting providers can change. The product should keep stable Ravi-owned IDs and map provider-specific IDs at the boundary.

## Why An Action Registry

Console development slows down when every feature re-implements route parsing,
auth, organization resolution, schemas, frontend fetchers, CLI wrappers, and
audit. A server-side action registry lets the product declare the operation once
and project it into HTTP, SDK, TanStack, CLI, Ravi Apps, and tools.

Ravi's annotated CLI model is the inspiration, but Console must keep web actions
as in-process server handlers. CLI is a projection, not the root runtime for
frontend behavior.

## Why Surfaces

`console.ravi.bot`, internal control, and a future Jarvis-style Console can use
the same platform with different visible tools. The URL/host should select the
experience, while feature access, capabilities, and resource permissions still
decide what the user can actually do.
