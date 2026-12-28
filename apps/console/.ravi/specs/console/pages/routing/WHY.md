---
id: console/pages/routing
mode: why
---

# Why Routing Uses Active Site Releases

A site should feel like one coherent web surface, even when composed from many
artifacts.

Resolving through an active release gives the Worker a stable snapshot of the
route map. A user can publish a new route, update only `/pitch`, or reactivate a
previous release for the whole site without mutating old route bindings.

## Why Route Matching Is Small

Exact, prefix, and SPA routes cover the useful static hosting cases without
turning Phase 1 into a programmable routing product.

More complex rewrites, redirects, and edge functions can come later after the
basic publish model is reliable.
