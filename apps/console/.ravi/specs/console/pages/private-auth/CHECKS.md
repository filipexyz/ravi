---
id: console/pages/private-auth
mode: checks
---

# Ravi Pages Private Auth Checks

Before shipping private Pages to production:

- Raw session/JWT tokens are not placed in URL query parameters.
- Auth redirect uses a short-lived one-time claim code.
- Claim codes are single-use and consumed atomically.
- Claim codes are stored only as hashes/verifiers.
- Claim codes expire in 60 seconds by default and never exceed 5 minutes.
- Return targets are validated against registered active Pages hosts, not just
  by suffix.
- Active Pages custom hostnames pass return target validation through
  `page_domain_bindings` and `domain_bindings`.
- Auth start resolves the target site organization before workspace selection,
  so multi-org users can open private Pages links without a selected Console
  organization cookie.
- Console private auth start is protected by WorkOS AuthKit.
- WorkOS proves identity only; Ravi-owned policy authorizes access.
- Pages sessions are revocable server-side.
- Pages session secrets are stored only as hashes/verifiers.
- Pages sessions are bound to user, org, site, host, and expiration.
- The same session is the viewer identity for `/_ravi/connectors/exec`
  (`console/pages/connectors`); it is not a publisher or OAuth credential.
- Console resolve re-checks current project/site/route read access.
- Removing project access prevents future private resolves before cookie expiry.
- Worker-to-Console resolve requires the internal control token.
- `RAVI_PAGES_CONTROL_TOKEN` is not reused as the Pages auth/session secret.
- Production deploy fails closed without a dedicated Pages auth/session secret.
- Pages cookie is host-only and has no `Domain` attribute.
- Pages cookie uses `Secure`, `HttpOnly`, `SameSite=Lax`, and `Path=/`.
- Pages cookie should use the `__Host-` prefix.
- Worker clears stale/invalid Pages cookies on denied or expired session states.
- Private route resolve responses do not include R2 keys or file metadata when
  access is denied.
- Private responses use no shared public cache by default.
- Cloudflare cache rules do not strip `Set-Cookie` from auth/claim responses.
- Auth start, claim exchange, resolve, and denial loops are rate-limited.
- Browser auth-start failures render styled HTML; JSON clients
  (`Accept: application/json` without html, or `?format=json`) receive
  `pages_access_denied` with `org_forbidden` | `project_forbidden` |
  `workspace_selection_required`, or `invalid_return_to`.
- Workspace selection on auth start is not labeled `not_found`.
- Auth-start denial copy does not leak other organization names or ids.
- A stale or denied Pages session cookie is cleared and redirected through
  private auth again instead of leaving the user on an opaque 404.
- WorkOS login identity matches existing Ravi users/memberships by
  case-insensitive email before claim-code authorization.
- Audit events exist for auth start, claim create/consume/replay, session
  create/revoke/expire, private allow, private deny, and internal auth failure.
- Audit/log metadata never stores raw claim codes, session cookies, WorkOS
  tokens, R2 credentials, presigned upload URLs, or file contents.
- E2E coverage exists for anonymous redirect, authenticated allow,
  authenticated deny, revoked access, consumed-code replay, expired code, stale
  session cookie clearing, and private asset cache headers.

Guests on marked routes (`console/knowledge/marks`):

- Resolve sets `guestChat` only for a guest on an HTML route with an active
  `page_viewers` mark (read from `page_routes`) and Page Chat available; it
  never sets `toolbar` for a guest. A failing mark lookup serves the page
  without `guestChat`.
- `resolvePagesGuestViewer` returns only `{ userId, sessionId }` for an active
  `human_viewer` session of the site, and null for a capture session, another
  site or host, or an expired session.
