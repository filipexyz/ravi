---
id: console/surfaces
mode: why
---

# Console Surfaces Rationale

## Why URL-Aware Surfaces

The Console should be able to support different control surfaces over the same
platform: default Console, internal control, Jarvis-style assistant, and future
customer-specific consoles.

The host and URL are useful signals for what experience the user expects.
However, they are not authorization. The surface resolver only selects which
registered actions may be considered for display.

## Why Server-Side Tool Discovery

If the browser decides which tools exist, hidden tools will drift across pages
and can leak internal product structure. Server-side discovery lets the platform
combine current user, org, URL, feature access, capabilities, and resource
authorization before returning a safe list.

## Why Navigation And Tools Share Metadata

Navigation, command palette, agent tools, and app manifests are all projections
of the same underlying capability map. Keeping them separate causes drift: a user
can see a page but not the action, or an agent can call a tool the UI hides.

Shared metadata keeps the product faster to develop and safer to operate.
