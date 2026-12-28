---
id: console/ravi-link
mode: runbook
---

# Ravi Link Runbook

## Triage Order

1. Confirm the CLI session is active (`ravi whoami`) and note organization,
   user, and local installation ids.
2. Inspect `ravi_link_requests` for the installation and contact (status,
   `failure_reason`, `expires_at`, `approved_by_user_id`).
3. Inspect `ravi_actor_bindings` for the installation and contact.
4. Inspect `audit_events` for `ravi_link.*` with the same ids.

```sql
select id, status, failure_reason, expires_at, approved_by_user_id, binding_id, created_at
from ravi_link_requests
where installation_id = $installation and contact_id = $contact
order by created_at desc;
```

## `ravi link` Returns LOCAL_INSTALLATION_MISSING

The CLI session's installation row is gone. Re-run `ravi login`. Older OSS
builds sent a locally generated `installationId`; Console now ignores the
body and uses the session installation, and any other id is
`INSTALLATION_MISMATCH`.

## `ravi link` Returns LINK_APPROVAL_REQUIRED

An old OSS build is calling the closed direct POST. Update `ravi.bot`.

## The Person Sees "This link was sent to someone else"

`LINK_USER_MISMATCH`: either the Console session is impersonated, or the
request carried the chat account's email and the approver's verified Console
email differs. Ask them to sign in with the account that uses the same email,
or to ask for a new link. Do not edit the request row.

## The Person Sees "This chat account is already linked"

`CONFLICT`: another Console user holds the active binding. That user unlinks
on `/link`, or the person runs `ravi unlink` in the chat (installation-level
revoke), then `ravi link` again.

## Expired Or Used Links

Links last 10 minutes and work once. Asking again in the chat replaces the
pending link. Nothing to repair by hand.

## Revoking Access Fast

- The bound user: `/link` -> Unlink.
- The installation: `ravi unlink` in the person's own turn, or
  `DELETE /api/cli/link` with the binding id from that installation's session.
- Revoking the local installation cascades every binding and request.

## Incident Evidence

Record organization, installation, console user, contact, request and binding
ids plus the error code. Never copy link tokens, CLI tokens, emails or
connector secrets into the incident note.
