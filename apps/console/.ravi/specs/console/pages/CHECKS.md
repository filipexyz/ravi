---
id: console/pages
mode: checks
---

# Ravi Pages Checks

Before implementing or changing Ravi Pages, verify:

- No Ravi Pages product spec was added to open-source `ravi.bot`.
- Cloudflare Pages is not used as the primary `*.ravi.page` serving primitive.
- The Worker handles wildcard routing in code instead of creating one edge route
  per artifact.
- R2 buckets remain private unless a future spec explicitly changes the serving
  boundary.
- Project-owned host identity, route assignment, artifact identity, artifact
  versions, publish records, and active releases are separate concepts.
- A Pages-enabled project has at most one active Ravi-hosted default host.
- Users cannot create arbitrary extra `*.ravi.page` slugs through Console UI,
  CLI, or public API.
- Extra public surfaces inside a project are routes or custom domains, not
  additional Ravi-hosted site slugs.
- The primary Console Pages overview lists current published page URLs derived
  from active release routes instead of making `page_sites` the main visual
  unit.
- The Pages list shows each page as a card with its preview, title, path, when
  it was published, its effective visibility and new comments; the card opens
  the page's own screen, and Copy (first URL) and Open (Console Pages auth
  start) stay on the card.
- Hosts, domains, releases, DNS setup, match policy, and manifest details live
  on the host settings screen, not on the list.
- `/p/<project>/pages/<host>` answers for every host of the project (the
  hosted Page's `Console` link), and `?page=` / `?path=` links reach the page's
  screen or say it is no longer published.
- A Public route capped by a stricter host default reads with the stricter
  visibility and says why; a stale preview looks different from a current one.
- People who can't publish see no write affordances and trigger no captures.
- A page whose unread comments block the next publish says what they block
  and how to clear them.
- A comment left in the top bar of a page on a mounted route (`/weekly`, served
  at `/weekly/`) shows on that page's Console screen and counts on its card.
- The Pages history read needs project read access, stays inside the caller's
  organization and project, and with `routeId` lists only that page's changes.
- Project Pages slugs are globally unique in the hosted namespace, even if
  internal project slugs remain organization-scoped during migration.
- User routes cannot claim `/_ravi/*`.
- Pages connector catalog and exec live under `/_ravi/connectors/*` and
  are governed by `console/pages/connectors`. They use the viewer Pages
  session, not publisher OAuth tokens, and are not the `link.ravi.so`
  vault.
- A site can route `/` and `/pitch` to different artifacts.
- Publish modes are governed by `console/pages/publish`.
- Route matching is governed by `console/pages/routing`.
- Production private access is governed by `console/pages/private-auth`.
- Password-protected access is governed by `console/pages/password-access`.
- Public edge resolve is governed by `console/pages/edge-resolve`.
- Admin transfer of a hosted Pages site preserves `*.ravi.page`, updates all
  site-scoped rows transactionally, moves only site-exclusive artifacts, rejects
  active upload sessions and custom domain bindings, writes source/target
  audit entries, and remains support-only rather than a public extra-slug flow.
- The apex host `ravi.page` renders the standard Ravi Pages product page, not a
  JSON error.
- Browser-facing public Pages errors render branded HTML pages with coarse
  status text instead of raw JSON. Reserved machine endpoints such as
  `/_ravi/health` may remain JSON.
- Pages access diagnostics are available only through authenticated
  Console/CLI control surfaces, are scoped to a project the caller can inspect,
  and return safe reason codes for user/site/route access decisions without raw
  tokens, claim codes, cookies, object storage keys, or private file contents.
- Public hot-path serving avoids Console/Postgres when an active edge manifest
  can resolve the route safely.
- Non-root `prefix` and `spa` mounts canonicalize the bare route with one
  trailing slash so relative assets resolve below the mount; authored
  root-relative paths remain invalid unless the artifact is mounted at `/`.
- Publishing creates immutable versions.
- Release activation preserves version history and does not require re-uploading
  known artifact files.
- Private access uses WorkOS for identity and Ravi policy for authorization.
- Private page sessions use host-only `__Host-` cookies with no `Domain`
  attribute.
- Private auth does not put raw session/JWT tokens in URL query parameters.
- Private auth uses revocable server-visible Pages sessions.
- Current Ravi permissions are rechecked before private object metadata is
  returned.
- Private responses are not cached in a shared public cache by default.
- Password-protected routes fail closed before R2 object reads when no current
  route/site password policy and scoped visitor session match.
- Raw Page passwords, password hashes, salts, and visitor session tokens never
  appear in edge manifests, API read models, logs, audit metadata, or URLs.
- Password rotation or removal invalidates prior visitor sessions by policy
  version without changing or rolling back page content.
- Slug and route path errors do not leak reserved, taken, or risk-rule details.
- Every publish, release activation, visibility change, and private access decision
  is audit/event visible.
- CLI `PATCH /api/cli/projects/:projectRef/pages/visibility` flips one
  published route through `updateAuthorizedPagesRouteVisibility` without a
  content upload, accepts only `public|private|protected_link`, and leaves
  site-only `PATCH .../pages` `defaultVisibility` unchanged.
- Site `defaultVisibility` does not override an explicit non-public route
  visibility; operators use the route visibility CLI or overlay for that.
- Pages custom domains remain Phase 2 unless they bind through
  `console/domains` root claims and keep Pages readiness separate from Mail
  readiness.
- Pages custom-domain creation lives on the target Pages site configuration
  surface; Organization -> Domains remains ownership/inventory and does not ask
  users to pick a project/site manually.
- Pages custom-domain creation defaults to a subdomain (`www.<domain>`) and does
  not create apex bindings implicitly.
- Pages custom-domain readiness UI shows the expected CNAME target instead of a
  raw `pending/pending` status, and DNS values wrap instead of truncating.
- Legacy apex Pages bindings render as unsupported/terminal, not as normal
  pending bindings.
- Legacy apex Pages bindings expose a direct repair action to create the
  recommended `www.<domain>` binding for the same site, show the DNS
  instructions required for that replacement inline, and the apex row is hidden
  once that replacement exists.
- Pages binding can be created after root ownership verification and before Mail
  is configured for the same claim.
- Pages binding readiness checks DNS target, edge route, TLS/certificate, target
  site, release state when applicable, and access policy.
- Pages custom-domain setup does not mutate Mail MX, DKIM, SPF, DMARC, mailbox,
  or Mail route state.
- Public Pages security headers do not block first-party camera/microphone
  requests at the Permissions-Policy layer; the browser permission prompt remains
  the authorization boundary for those device APIs.
- Every Pages Worker request that carries `RAVI_PAGES_CONTROL_TOKEN` builds its
  Console URL with `consoleEndpoint` and goes only to the origin of
  `RAVI_CONSOLE_API_URL`: a path variable that resolves to another origin, or to a
  URL with userinfo, is refused before the request. This judges the URL of the
  first request, not redirects. The copies of `console-endpoint.ts` in the Pages,
  Mail and MCP Workers stay byte-identical. Guard:
  `workers/pages/src/console-endpoint.test.ts` (behavior, copies and the scan for
  `new URL(` over a `*_PATH` variable).
