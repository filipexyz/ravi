---
id: console/workos
mode: runbook
---

# Console WorkOS Boundary / RUNBOOK

## Unblock A CLI `ORG_ACCESS_DENIED` (Israel-class)

Symptom: `ravi pages publish` or `ravi login` returns
`ORG_ACCESS_DENIED` with a WorkOS organization-role message. Cloudflare
tunnel / `HOST_UNREACHABLE` workarounds are unrelated; this is claims or
membership, not sandbox reachability.

1. Read the CLI message. It should name the claim shape and slug, list
   accepted Console roles, and tell the user to re-approve via
   `/cli/authorize?user_code=…`.
2. In Console logs, find `WorkOS CLI organization role was missing or unmapped`
   or `WorkOS CLI identity mapping failed`. Confirm:
   - `roleClaimShape` (`string` / `object` / `array` / `missing`)
   - `roleSlugs` (often `member` or an unknown custom slug)
   - `parserPath` (`workos_member_alias`, `unmapped_slug`, `missing_claim`)
   - `organizationIdSuffix`
   - `userOnlyFallbackPossible`
   - later `resolution: existing_ravi_membership` if the user already had a
     Ravi membership
3. If the slug is `member` and exchange still fails, the user has no linked
   Ravi membership. Ask an org owner to add them in Console with
   `developer` or `admin` if they need to publish.
4. If the slug is unknown, assign a Console-compatible WorkOS role
   (`admin`) or a Console membership role (`developer` / `admin` / `owner`).
5. If SSO may have used the wrong GitHub/Google account, retry `ravi login`
   in a private window.
6. Preferred login path: `ravi login` → approve at `/cli/authorize` so
   Console uses Ravi memberships instead of the raw JWT role alone.

Do not log or paste raw access tokens, refresh tokens, or full email
addresses into tickets.
