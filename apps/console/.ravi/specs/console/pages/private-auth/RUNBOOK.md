---
id: console/pages/private-auth
mode: runbook
---

# Ravi Pages Private Auth Runbook

## Provisioning

Production must have:

1. WorkOS AuthKit configured for `console.ravi.bot`.
2. `RAVI_PAGES_CONTROL_TOKEN` set in Console and Worker.
3. Dedicated Pages auth/session secret set in Console.
4. R2 bucket private and bound to the Worker.
5. Worker routes deployed for `*.ravi.page/*` and SaaS custom hostname traffic
   through `*/*` on the `ravi.page` zone.
6. Console resolve endpoint reachable only with the Worker control token.
7. Rate limits configured for auth start, claim, resolve, and deny loops.
8. Audit/event sink available for private auth events.

## Anonymous User Cannot Open Private Page

Expected flow:

1. Request `https://site.ravi.page/private`.
2. Worker receives `private` from Console resolve.
3. Worker redirects to Console private auth start.
4. Console redirects through WorkOS if the browser has no Console session.
5. No private R2 object key or file metadata is returned to the browser.

If the user receives `404` immediately, inspect:

- site is active;
- site host resolves to the intended `page_site`;
- release is active;
- route exists and has private visibility;
- Worker has the current code and control token;
- Console resolve returns `private`, not `not_found`;
- Worker private auth redirect branch is active.

## Authenticated User Cannot Open Private Page

Check:

1. WorkOS session is valid on `console.ravi.bot`.
2. WorkOS identity maps to Ravi user.
3. Ravi user belongs to the active organization.
4. Ravi user currently has project/site read access.
5. Claim code was created.
6. Browser returned to `/_ravi/auth/claim`.
7. Worker consumed the claim code successfully.
8. `__Host-ravi_page_session` cookie was set on the Pages host.
9. Console resolve accepts the Pages session and returns object metadata.
10. Worker can read the R2 final object key.

## Auth Loop

An auth loop usually means:

- cookie is scoped incorrectly;
- cookie name changed between Worker and Console;
- claim code is expired before consume;
- Console and Worker secrets do not match;
- WorkOS callback returns to Console but original return target is lost;
- Console resolve rejects current policy after session creation.

Clear the Pages host cookie and retry. Then inspect claim-code and
pages-session events by request id.

## Denied User Should Fail Closed

For a user without access:

- Console may authenticate them;
- Console MUST deny claim-code creation or private resolve;
- Worker MUST NOT serve R2 bytes;
- Worker SHOULD clear stale Pages cookies;
- resolve/edge public response SHOULD remain coarse;
- browser auth start SHOULD show a styled denial page (org vs project vs
  workspace selection vs invalid return target), not raw `{ "error": "not_found" }`;
- JSON auth start SHOULD use `pages_access_denied` or `invalid_return_to`.

## Secret Rotation

Preferred rotation:

1. Add new secret as primary and keep previous as accepted verifier.
2. Deploy Console.
3. Deploy Worker if cookie/session shape changed.
4. Wait one max session TTL.
5. Remove previous verifier.

Emergency rotation:

1. Replace secret.
2. Revoke all active Pages sessions.
3. Clear edge cache if any private cache policy was enabled.
4. Audit invalid-session spikes.

## Incident Response

If private content may have leaked:

1. Disable affected site or route.
2. Revoke Pages sessions for affected site/organization.
3. Rotate Pages auth/session secret if token exposure is suspected.
4. Rotate Worker control token if internal boundary exposure is suspected.
5. Check Worker and Console logs for object keys served.
6. Check audit events for private route allowed/denied patterns.
7. Preserve request ids and release ids for follow-up.
