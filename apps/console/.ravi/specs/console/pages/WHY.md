---
id: console/pages
mode: why
---

# Why Ravi Pages Uses Workers, R2, And Route Pointers

## Workers Instead Of Cloudflare Pages

Ravi Pages needs wildcard tenant routing, private access checks, route-to-artifact
indirection, custom headers, metrics, audit hooks, and future custom hostname
support.

Cloudflare Workers provide a programmable edge boundary that can resolve
`hostname + pathname` through Console policy before reading R2. Cloudflare Pages
is a good static site product, but it is not the right primitive for a
multi-tenant artifact hosting control plane.

## Private R2 Behind The Worker

Keeping R2 private preserves one serving boundary for public and private assets.

Even public artifacts benefit from going through the Worker because the Worker
can apply cache headers, site releases, observability, release activation
behavior, and consistent error handling.

## Site Releases Instead Of Per-Route Pointers

Ravi Console does not yet need runtime stage or rollout primitives.

The product need is simpler:

- create immutable artifact versions;
- publish them;
- map host/path routes to artifacts;
- activate a complete site route map atomically.

This keeps Phase 1 small while leaving room for a future runtime model if Ravi
later hosts server-side processes.

Per-route pointers are tempting, but they make multi-route sites harder to keep
consistent. A site release captures the full active route map, so a user can
reactivate a previous whole-site release or update one route by creating a new
release without mutating history.

## Why Pages Are Project-Owned

Projects are product/workspace containers. Pages are public or private web
surfaces inside that container.

The previous multi-site model let one project own many independent
`*.ravi.page` slugs. That was flexible, but it made the product harder to use:
users and agents had to pick both a project and a site, and the site could
accidentally live in the wrong organization or project.

The cleaner model is that the project owns one default Ravi-hosted hostname and
many published routes. A landing page, docs, pitch page, internal review
surface, and generated demos become:

```text
acme-core.ravi.page/
acme-core.ravi.page/docs
acme-core.ravi.page/pitch
acme-core.ravi.page/review
acme-core.ravi.page/demos/demo-1
```

This keeps repository links, agents, specs, provider connections, billing
context, audit, permissions, and Project Lens state centered on the project.
When a web surface needs a separate `*.ravi.page` identity, it should usually
be a separate project. When it needs a branded hostname, it should use a custom
domain alias.

## Host-Only Private Cookies

Artifacts may contain user-controlled JavaScript.

A cookie scoped to `.ravi.page` would be shared across all hosted subdomains and
would create unnecessary cross-site risk between unrelated artifacts. Host-only
`__Host-` cookies keep private sessions scoped to the requested artifact host.

## Separate Identity And Authorization

WorkOS proves the human identity and session.

Ravi still decides whether that human may read a specific organization,
project, site, route, artifact, or version. This separation keeps provider
details out of product policy and lets Ravi add API keys, agent tokens, and
service credentials later without rewriting the model.
