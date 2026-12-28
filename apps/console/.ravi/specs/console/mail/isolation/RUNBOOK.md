# Runbook

## Verify Agent Mail Access

1. Resolve runtime actor and organization.
2. Resolve current mailbox access from Ravi's agent/project permission service.
3. Confirm requested mailbox id belongs to the same organization/project.
4. Confirm requested operation is covered by scope.
5. Deny with generic error if any check fails.

## Investigate Possible Leak

1. Preserve request id and audit events.
2. Identify actor, organization, project, agent, mailbox, and message.
3. Check service query predicates for organization/project filters.
4. Check assignments/permissions at the time of access.
5. Check whether decrypted content was logged or indexed.
6. Treat confirmed cross-tenant exposure as a security incident.
