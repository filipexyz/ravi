---
id: console/ravi-control
mode: runbook
---

# Ravi Control Runbook

## Triage Order

1. Resolve organization, actor, installation, optional project scope, and
   requested product action.
2. Inspect safe installation desired/observed state and connection age.
3. Inspect the Console policy decision and active binding version.
4. Inspect operation state, adapter, retries, expiry, and terminal evidence.
5. Inspect the local Ravi permission decision and approval state.
6. Use runtime traces or adapter diagnostics only after product identity is
   resolved. Never start from a private address, VM id, or credential.

## Installation Missing

- Confirm selected organization and resource scope.
- Verify the installation is active and not revoked or being transferred.
- Verify project association is not narrowing the actor out.
- Treat unauthorized and absent resources consistently; do not reveal hidden
  installation existence through counts, errors, search, or timing details.

## Chat Does Not Respond

- Verify the message exists as a canonical local Ravi chat message.
- Verify actor, chat, target agent, session, turn, and operation ids separately.
- Verify idempotency did not reject a duplicate after the original succeeded.
- Verify the chat and session cursors are advancing.
- Verify Console and local permission decisions and pending approval.
- Confirm the path did not fall back to `sessions.send` or `[System] Inform`.

## Operation Stalls

- Distinguish queued, dispatched, accepted, executing, awaiting approval, and
  terminal state.
- Check claim/adapter lease age and reconnect state.
- Reconcile desired and observed state before retrying.
- Retry only when the action contract is idempotent and the prior outcome is
  known. Expire ambiguous destructive work instead of replaying it.

## Connection Offline

- Managed: inspect runtime-control, host, guest readiness, private controller
  credential reference, and SDK health without exposing the credential.
- Linked: inspect relay cell assignment, installation heartbeat, protocol
  compatibility, queue bounds, and revoke state.
- Tailscale may be used by operators to diagnose the host; it is not evidence
  that the product connection or authorization works.

## Access Denied

Permission explain should identify the safe denial source:

- no Console role or resource binding;
- project narrowing;
- expired/revoked policy or operation grant;
- approval required/expired/denied;
- incompatible or absent capability snapshot;
- local agent identity or Permission Provider Runtime denial.

Do not surface raw capability tokens, hidden resource names, policy source
documents, or local secret metadata.

## Revocation

1. Mark the actor binding, grant, connection, or installation revoked.
2. Stop minting new operation/view tickets.
3. Close affected live streams/connections within the declared SLO.
4. Ask local Ravi to reject outstanding unaccepted grants.
5. Preserve safe audit and terminal operation evidence.
6. Rotate installation/controller identity when compromise is suspected.

## Incident Evidence

Capture source revision, environment, organization/installation opaque ids,
operation ids, policy versions, adapter kind, safe timestamps, retry counts,
close/failure codes, and terminal evidence. Never copy message content,
credentials, prompts, tool arguments, files, or raw provider payloads into the
incident artifact.
