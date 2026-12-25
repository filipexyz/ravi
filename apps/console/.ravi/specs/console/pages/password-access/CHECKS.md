---
id: console/pages/password-access
mode: checks
---

# Ravi Pages Password Access Checks

- Pages uses a Pages-specific visibility enum; generic artifact visibility does
  not gain `password`.
- Password policies bind to stable site/route identity, not release rows.
- Password hashes use Argon2id and are absent from all read projections and edge
  manifests.
- A missing active policy for effective `password` visibility fails closed.
- Worker challenge rendering happens before any protected R2 object read.
- Password verification uses an authenticated Worker-to-Console request.
- Password body and return target are size- and origin-bounded.
- Challenge HTML and visitor-facing errors are Brazilian Portuguese while
  machine error identifiers remain stable.
- Password forms carry a short-lived host-only double-submit token; exact
  same-origin `Origin` and same-origin document Fetch Metadata are bounded
  compatibility paths.
- Cross-origin password submissions without the host-bound form challenge are
  rejected before the Console control boundary.
- Cookie is `__Host-`, host-only, `Secure`, `HttpOnly`, `SameSite=Lax`, and
  `Path=/`.
- Route sessions cannot unlock neighboring routes.
- Site sessions unlock only routes inheriting the same site policy.
- Policy version mismatch, rotation, removal, expiry, disabled site/release, or
  host mismatch denies access and clears the stale cookie.
- Challenge and protected responses are not shared-cacheable.
- Configuration and access decisions are audited without passwords, hashes,
  salts, raw tokens, or client addresses.
- Authenticated CLI `set`, `status`, and `remove` resolve project/site/route
  identity server-side and return only safe policy state.
- CLI `set` configures policy before route visibility becomes `password`; CLI
  `remove` activates an explicit non-password visibility before disabling the
  policy.
- Non-password route visibility CLI (`PATCH .../pages/visibility`) does not
  accept `password`.
- CLI help and command metadata expose no password argument or environment
  input. TTY input is hidden/confirmed and automation input is stdin-only.
- CLI human and JSON output, errors, request diagnostics, and tests contain no
  plaintext password.
- Public, protected-link, private, reserved assets, SPA fallback, mounted route,
  custom host, toolbar, and capture regressions pass.
