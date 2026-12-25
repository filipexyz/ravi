# Checks

- Every mail query filters by `organization_id`.
- Every project-scoped query validates `project_id` ownership.
- No mail tool trusts prompt context as authorization.
- Mail access policy is checked for every read, decrypt, send, and reply.
- Revoked assignments/permissions fail immediately.
- Error tests prove cross-tenant resources return generic failure.
- Search tests prove one mailbox cannot return another mailbox's content.
