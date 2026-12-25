---
id: console/pages
mode: runbook
---

# Ravi Pages Runbook

## Provisioning Checklist

1. Add `ravi.page` to Cloudflare.
2. Create a proxied wildcard DNS record for `*.ravi.page`.
3. Deploy the Ravi Pages Worker.
4. Bind the private R2 bucket to the Worker.
5. Configure Worker routes for both Ravi-owned subdomains and SaaS custom
   hostname traffic: `*.ravi.page/*` and `*/*` on the `ravi.page` zone.
6. Configure Console API credentials for Worker-to-Console calls.
7. Configure Console publish credentials for writing R2 objects.

## Publish Debug Flow

When publish fails:

1. Inspect the Console publish record.
2. Check artifact version creation status.
3. Check manifest validation errors.
4. Check R2 object write errors.
5. Check quota and entitlement decisions.
6. Check project Pages host release creation and activation status.
7. Confirm audit events were emitted for the failure.

## Serving Debug Flow

When a page does not load:

1. Resolve the hostname to `page_site`.
2. Resolve the path to `page_route`.
3. Confirm the site has an active release.
4. Confirm the active release has a matching route binding.
5. Confirm the target artifact version exists and is completed.
6. Confirm the manifest key exists in R2.
7. Confirm the requested object maps to a manifest entry.
8. Inspect Worker logs with request id.

## Route Visibility Still Private After Site Public

Site `defaultVisibility` does not override an explicit route visibility. If
visitors still 302 to login after `ravi pages visibility <site> public`:

1. Confirm the active release route visibility, not only the site default.
2. Flip the published route without re-uploading content:

```bash
ravi pages visibility <site> public --route / --execute
```

3. Confirm Console `PATCH /api/cli/projects/:projectRef/pages/visibility`
   returned the route `effectiveVisibility` and created a new release that
   reused the previous artifact versions.
4. Confirm the Worker/edge manifest now serves that effective visibility.

## Private Access Debug Flow

When private access fails:

1. Check whether the route visibility is private.
2. Confirm the browser was redirected through Console auth.
3. Confirm WorkOS session resolved to a Ravi user.
4. Confirm Ravi policy allowed the user for the site or route.
5. Confirm the access ticket was created and not expired.
6. Confirm the Worker consumed the ticket once.
7. Confirm the host-only `__Host-ravi_page_session` cookie is present on the
   artifact host.
8. Confirm the cookie has no `Domain` attribute.

## Release Activation Debug Flow

Returning to prior content should only activate an existing release or create a
new release from previous route bindings. It should not re-upload immutable files
when a known release already exists.

If release activation appears to lose data:

1. Confirm old artifact versions still exist.
2. Confirm R2 objects for old versions still exist.
3. Inspect `page_site_releases` and `page_release_routes`.
4. Confirm the active release changed to the intended release.
5. Purge or bypass cache for the entrypoint route if stale HTML is being served.

## Common Failure Classes

- Unknown host: no active `page_site`.
- Unknown route: no active `page_route` for the path.
- Missing release: site has no active release.
- Missing version: route binding references an unavailable artifact version.
- Missing object: manifest points to an R2 key that does not exist.
- Auth loop: ticket claim fails or cookie is scoped incorrectly.
- Asset breakage: mounted artifact used root-relative paths without rewritten or
  Ravi-owned immutable asset URLs.
- Stale route: cache still contains old entrypoint after release activation.

## Project-Owned Pages Debug Flow

When a project cannot publish to its expected `*.ravi.page` host:

1. Confirm the project exists in the intended organization.
2. Confirm the project has exactly one active project-owned Pages host.
3. If the expected host slug is already taken by another project/org, use the
   support/admin move flow only when transfer guards pass.
4. If there are multiple active Ravi-hosted sites in the project, migrate them
   explicitly into routes, custom domains, or separate projects before disabling
   legacy site creation.
5. Do not create a second `*.ravi.page` slug to work around a route or publish
   problem.
