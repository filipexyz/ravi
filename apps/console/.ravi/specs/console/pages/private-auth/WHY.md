---
id: console/pages/private-auth
mode: why
---

# Why Ravi Pages Private Auth Uses One-Time Codes

## Why Not Put The Session Token In The URL

URLs leak more easily than cookies:

- browser history;
- server and edge access logs;
- analytics tools;
- screenshots;
- support traces;
- `Referer` headers when a page loads or links to third-party resources.

OAuth security guidance prefers authorization-code style flows because access
tokens in browser-visible authorization responses are easier to leak and replay.
Ravi Pages should copy that shape: the URL may contain a short-lived one-time
code, but the real session secret is delivered only to the Worker through the
internal Console boundary.

## Why The Worker Does Not Authorize Alone

The Worker is the edge serving boundary, but Console owns product policy.

Keeping authorization in Console avoids duplicating membership logic, project
policy, site visibility, route visibility, revocation, audit, and future
billing/entitlement checks in Worker code.

The Worker can remain small:

```text
parse request -> call Console -> serve approved R2 object
```

## Why Pages Sessions Are Server-Visible

A purely self-contained JWT is fast but hard to revoke.

Production private content needs access removal to take effect quickly when:

- a user leaves an organization;
- a user's project role changes;
- a site is disabled;
- a private artifact is unpublished;
- an incident requires mass revocation.

Server-visible sessions let Console revoke, audit, inspect, and rate-limit
without waiting for a long token expiration.

## Why Host-Only Cookies

Ravi Pages hosts user-controlled HTML and JavaScript.

A cookie scoped to `.ravi.page` would be sent to every tenant subdomain. That
would increase blast radius if one hosted page has XSS or malicious content.

A host-only `__Host-` cookie keeps the private session scoped to the one
requested Pages host and prevents sibling subdomains from receiving it.

## Why Current Auth Must Be Rechecked

A Pages session proves that access was granted at issuance time. It does not
prove the user is still allowed.

Console resolve must re-check current Ravi-owned project/site/route access so
permission changes, membership removal, and site disablement can take effect
before the browser cookie expires.

## Why Private Cache Defaults To No-Store

Public artifacts benefit from long-lived immutable caching.

Private content has different constraints. Shared cache mistakes can leak
private HTML or assets between users. Phase 1 should choose `private, no-store`
for private responses and introduce more granular private caching only after the
cache key, invalidation, and revocation story is explicit.

## Why WorkOS Remains Only Identity

WorkOS AuthKit handles user authentication and session management for Console.

Ravi still needs its own project, site, route, artifact, and release policy.
Keeping WorkOS and Ravi responsibilities separate lets Ravi add CLI, service,
agent, and MCP credentials later without treating a browser session as the
universal authorization mechanism.
